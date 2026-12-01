import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createRemoteBridge } from "./remote-bridge.mjs";

function httpReq(port, pathname, { method = "GET", body, headers = {} } = {}) {
  const raw = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: {
        ...(raw ? { "content-type": "application/json", "content-length": raw.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json: String(res.headers["content-type"] || "").includes("json") && text ? JSON.parse(text) : null,
        });
      });
    });
    req.on("error", reject);
    req.end(raw);
  });
}

function openSse(port, pathname, headers = {}) {
  const events = [];
  let waiters = [];
  let buf = "";
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.request({ hostname: "127.0.0.1", port, path: pathname, method: "GET", headers }, (res) => {
      resolve(res.statusCode);
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8").replace(/\r\n?/g, "\n");
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame.trim() || frame.startsWith(":")) continue;
          let event = "";
          let id = "";
          const dataLines = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("id:")) id = line.slice(3).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          const parsed = { event, id, data: dataLines.length ? JSON.parse(dataLines.join("\n")) : null };
          events.push(parsed);
          const pending = waiters;
          waiters = [];
          for (const w of pending) w();
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
  return {
    ready,
    events,
    async waitFor(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await Promise.race([
          new Promise((r) => waiters.push(r)),
          new Promise((_, rej) => setTimeout(() => rej(new Error("SSE wait timeout")), Math.max(10, deadline - Date.now()))),
        ]);
      }
      throw new Error("SSE wait timeout");
    },
    close() {
      try { req.destroy(); } catch {}
    },
  };
}

test("Desktop bridge + CCR v2 + Mobile Web/PWA full bidirectional flow with permission approval", async () => {
  const bridge = createRemoteBridge({
    apiBaseUrl: "https://api.anthropic.com",
    pollTimeoutMs: 250,
    keepaliveMs: 60_000,
  });
  const bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "https://api.anthropic.com");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404);
      res.end();
    }
  });
  bridgeServer.listen(0, "127.0.0.1");
  await once(bridgeServer, "listening");
  const bridgePort = bridgeServer.address().port;
  const { port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" });

  try {
    // 1. 手机未鉴权必须 401；错误配对码 403；一次性配对码成功一次后立即失效
    assert.equal((await httpReq(mobilePort, "/api/remote/overview")).status, 401);
    assert.equal((await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: "wrong" } })).status, 403);

    const info = bridge.pairingInfo();
    assert.ok(info.pairCode);
    assert.match(info.url, new RegExp(`#pair=${info.pairCode}$`));

    const paired = await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: info.pairCode } });
    assert.equal(paired.status, 200);
    const cookieHeader = paired.headers["set-cookie"][0].split(";")[0];
    assert.match(paired.headers["set-cookie"][0], /HttpOnly/i);
    assert.match(paired.headers["set-cookie"][0], /SameSite=Strict/i);
    // 重用同一个一次性配对码必须失败
    assert.equal((await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: info.pairCode } })).status, 403);

    // PWA 首页和 manifest 正常返回
    const pwa = await httpReq(mobilePort, "/");
    assert.equal(pwa.status, 200);
    assert.match(pwa.text, /ClaudeMom/);
    const manifest = await httpReq(mobilePort, "/manifest.webmanifest");
    assert.equal(manifest.status, 200);
    assert.equal(manifest.json.display, "standalone");

    // 2. Desktop 注册环境并开始长轮询 work/poll
    const reg = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "MacBook-Pro", directory: "/Users/me/app", max_sessions: 4 },
    });
    assert.equal(reg.status, 200);
    const envId = reg.json.environment_id;
    assert.match(envId, /^env_[0-9a-f]+$/);
    assert.ok(reg.json.environment_secret);

    // 没有任务时 work/poll 超时回 204
    const emptyPoll = await httpReq(bridgePort, `/v1/environments/${envId}/work/poll`);
    assert.equal(emptyPoll.status, 204);

    // 3. Desktop 挂起长轮询，同时手机端发起新任务 -> 立即唤醒 Desktop
    const pollPromise = httpReq(bridgePort, `/v1/environments/${envId}/work/poll`);
    const created = await httpReq(mobilePort, "/api/remote/sessions", {
      method: "POST",
      headers: { cookie: cookieHeader },
      body: { environmentId: envId, title: "Fix tests", prompt: "Run npm test" },
    });
    assert.equal(created.status, 201);
    const sessionId = created.json.session.id;
    assert.match(sessionId, /^session_[0-9a-f]+$/);

    const polled = await pollPromise;
    assert.equal(polled.status, 200);
    assert.equal(polled.json.data.type, "session");
    assert.equal(polled.json.data.id, sessionId);
    const secret = JSON.parse(Buffer.from(polled.json.secret, "base64url").toString("utf8"));
    assert.equal(secret.version, 1);
    assert.equal(secret.api_base_url, "https://api.anthropic.com");
    assert.ok(secret.session_ingress_token.startsWith("sk-ant-si-"));

    // ack + /bridge epoch 校验
    assert.equal((await httpReq(bridgePort, `/v1/environments/${envId}/work/${polled.json.id}/ack`, { method: "POST", body: {} })).status, 200);
    const br1 = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/bridge`, { method: "POST", body: {} });
    assert.equal(br1.status, 200);
    assert.equal(br1.json.worker_epoch, 1);
    assert.ok(br1.json.worker_jwt.startsWith("sk-ant-si-"));
    // expected_epoch 不一致返回 409
    const brConflict = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/bridge`, {
      method: "POST",
      body: { expected_epoch: 99 },
    });
    assert.equal(brConflict.status, 409);

    // 4. Desktop 打开 CCR v2 worker/events/stream，立即收到手机首条消息（seq=1）
    const workerStream = openSse(bridgePort, `/v1/code/sessions/${sessionId}/worker/events/stream?from_sequence_num=0`);
    const mobileStream = openSse(mobilePort, `/api/remote/sessions/${sessionId}/stream`, { cookie: cookieHeader });
    try {
      assert.equal(await workerStream.ready, 200);
      assert.equal(await mobileStream.ready, 200);

      const firstEvt = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.sequence_num === 1);
      assert.equal(firstEvt.data.payload.type, "user");
      assert.equal(firstEvt.data.payload.message.content, "Run npm test");

      // 5. Desktop 上报工具权限审批请求（can_use_tool）-> 手机 SSE 实时收到待审批命令
      const permPost = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/worker/events`, {
        method: "POST",
        body: {
          events: [{
            event_id: "evt_perm_1",
            payload: {
              type: "control_request",
              request_id: "req_bash_1",
              request: {
                subtype: "can_use_tool",
                tool_name: "Bash",
                input: { command: "npm test" },
                description: "Run test suite",
              },
            },
          }],
        },
      });
      assert.equal(permPost.status, 200);

      const permSnap = await mobileStream.waitFor((e) => e.event === "snapshot" && e.data?.pendingPermissions?.length === 1);
      assert.equal(permSnap.data.pendingPermissions[0].toolName, "Bash");
      assert.equal(permSnap.data.pendingPermissions[0].rawCommand, "npm test");

      // 6. 手机点「允许」-> Desktop worker SSE 立刻收到 control_response(allow)
      const allowRes = await httpReq(mobilePort, `/api/remote/sessions/${sessionId}/permissions/req_bash_1`, {
        method: "POST",
        headers: { cookie: cookieHeader },
        body: { behavior: "allow", updatedInput: { command: "npm test" } },
      });
      assert.equal(allowRes.status, 200);

      const ctrlResp = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.payload?.type === "control_response");
      assert.equal(ctrlResp.data.payload.response.request_id, "req_bash_1");
      assert.equal(ctrlResp.data.payload.response.response.behavior, "allow");

      // 7. Desktop 回传助手回复与 result -> 手机收到完整输出且状态回 idle
      await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/worker/events`, {
        method: "POST",
        body: {
          events: [
            { payload: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All 42 tests passed!" }] } } },
            { payload: { type: "result", subtype: "success", is_error: false } },
          ],
        },
      });

      const doneSnap = await mobileStream.waitFor((e) =>
        e.event === "snapshot" &&
        e.data?.status === "idle" &&
        e.data?.timeline?.some((t) => t.kind === "assistant" && t.text === "All 42 tests passed!"));
      assert.equal(doneSnap.data.pendingPermissions.length, 0);

      // 8. 手机发中断指令 -> Desktop 收到 control_request(interrupt)
      const intRes = await httpReq(mobilePort, `/api/remote/sessions/${sessionId}/interrupt`, {
        method: "POST",
        headers: { cookie: cookieHeader },
        body: {},
      });
      assert.equal(intRes.status, 200);
      const intEvt = await workerStream.waitFor((e) =>
        e.event === "client_event" && e.data?.payload?.request?.subtype === "interrupt");
      assert.equal(intEvt.data.payload.type, "control_request");
    } finally {
      workerStream.close();
      mobileStream.close();
    }

    // 9. Desktop 下线 & 注销
    assert.equal((await httpReq(bridgePort, `/v1/environments/bridge/${envId}/offline`, { method: "POST", body: {} })).status, 200);
    assert.equal((await httpReq(bridgePort, `/v1/environments/bridge/${envId}`, { method: "DELETE" })).status, 200);
    const afterOverview = await httpReq(mobilePort, "/api/remote/overview", { headers: { cookie: cookieHeader } });
    assert.equal(afterOverview.json.environments.length, 0);
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
  }
});
