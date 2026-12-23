import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { localRequestUrl, runtimeConfig } from "./runtime.mjs";

test("invalid request addresses stay inside the HTTP validation boundary", () => {
  assert.equal(localRequestUrl("/", "invalid host"), null);
  assert.equal(localRequestUrl("https://", "localhost"), null);
  assert.equal(localRequestUrl("/v1/models", undefined).pathname, "/v1/models");
});

test("gateway-only mode requires its own client token", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "missing-client-token-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = {
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_ONLY: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "http://localhost", CLAUDE_LOCAL_GATEWAY_MODEL: "test", CLAUDE_LOCAL_GATEWAY_KEY: "provider",
  };
  const startup = spawnSync(process.execPath, [fileURLToPath(new URL("./proxy.mjs", import.meta.url))], {
    cwd: root, env: { ...env, HOME: root, USERPROFILE: root, APPDATA: root }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /Invalid Claude local gateway configuration/);
  assert.throws(() => runtimeConfig(env), /Invalid Claude local gateway configuration/);
  assert.throws(() => runtimeConfig({ ...env, CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN: "" }), /Invalid Claude local gateway configuration/);
  for (const managed of ["0", "1"]) {
    assert.equal(runtimeConfig({ ...env, CLAUDE_LOCAL_MANAGED: managed, CLAUDE_LOCAL_GATEWAY_ONLY: "0",
      CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN: "unused" }).clientToken, "provider");
  }
  assert.throws(() => runtimeConfig({ ...env, CLAUDE_LOCAL_MANAGED: "0" }), /requires managed mode/);
});

for (const [format, prefix] of [["anthropic", ""], ["openai_responses", "/v1"], ["openai_responses", "/tenant/v1"]]) {
  test("3p " + format + prefix + " isolates credentials, routes and state", (t) => exerciseGateway(t, format, prefix));
}

test("an isolated gateway serves all routes without a managed state file", (t) =>
  exerciseGateway(t, "anthropic", "", true));

test("an isolated Responses gateway includes the WebP converter", (t) =>
  exerciseGateway(t, "openai_responses", "/v1", true));

async function startGatewayFixture(t, format, prefix, isolated) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-local-gateway-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ready = path.join(root, "ready.json");
  const state = path.join(root, "conversations.json");
  const original = Buffer.from(' { "conversations": [], "custom": true }\n');
  await fs.writeFile(state, original, { mode: 0o600 });
  const resources = path.join(root, "resources");
  const artifacts = path.join(root, "artifacts");
  await fs.mkdir(resources);
  const recording = path.join(root, "recording");
  for (const folder of ["mock", ".cache", "extensions"]) {
    await fs.mkdir(path.join(recording, folder), { recursive: true });
    await fs.writeFile(path.join(recording, folder, "fixture.json"), "{}");
  }
  await fs.writeFile(path.join(recording, "mock", "bootstrap.json"), "{}");
  // 即使代理自行处理了读取错误，也要记录对禁用目录的访问。
  const monitor = path.join(root, "observe.cjs");
  await fs.writeFile(monitor, [
    'const fs = require("node:fs"), path = require("node:path");',
    'const watched = JSON.parse(process.env.WATCHED_PATHS);',
    'for (const op of ["statSync", "lstatSync", "existsSync", "readFileSync", "readdirSync", "mkdirSync"]) {',
    '  const run = fs[op]; fs[op] = function (name, ...args) {',
    '    if (typeof name === "string" && watched.some(p => name === p || name.startsWith(p + path.sep)))',
    '      process.stderr.write("UNEXPECTED_FS " + op + " " + name + "\\n");',
    '    return run.call(this, name, ...args);',
    '  };',
    '}',
  ].join("\n"));
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    requests.push({
      path: req.url, method: req.method, beta: req.headers["anthropic-beta"], key: req.headers["x-api-key"], bearer: req.headers.authorization,
      raw, body: JSON.parse(raw),
    });
    const completed = { id: "resp_fixture", model: "fixture-model", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello" }] }],
      usage: { input_tokens: 2, output_tokens: 1 } };
    if (format === "anthropic" && requests.at(-1).body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('event: message_start\ndata: {"type":"message_start"}\n\nevent: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"Hello"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
    } else if (requests.at(-1).body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: response.completed\ndata: " + JSON.stringify({ type: "response.completed", response: completed }) + "\n\n");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(format === "anthropic" ? { type: "message", id: "fixture" } : completed));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });

  let proxy = fileURLToPath(new URL("./proxy.mjs", import.meta.url));
  if (isolated) {
    const gatewayDir = path.join(root, "gateway");
    await fs.mkdir(gatewayDir);
    for (const name of ["proxy.mjs", "runtime.mjs", "gateway.mjs", "responses.mjs", "webp.mjs", "webp-codec.wasm"]) {
      await fs.copyFile(new URL("./" + name, import.meta.url), path.join(gatewayDir, name));
    }
    proxy = path.join(gatewayDir, "proxy.mjs");
  }
  const child = spawn(process.execPath, [
    "--require", monitor,
    proxy,
    "--port", "0", "--ca", path.join(root, "nonexistent-ca"),
  ], {
    cwd: root,
    env: {
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      CODEX_PLUS_STATE_DIR: root,
      CLAUDE_LOCAL_MANAGED: "1",
      CLAUDE_LOCAL_GATEWAY_ONLY: "1",
      WATCHED_PATHS: JSON.stringify([recording, path.join(root, "cache"), path.join(root, "skills"), fileURLToPath(new URL("./mock", import.meta.url))]),
      CLAUDE_LOCAL_RECORDED_DIR: recording,
      CLAUDE_LOCAL_EXTENSIONS_DIR: path.join(recording, "extensions"),
      CLAUDE_LOCAL_GATEWAY_API_FORMAT: format,
      CLAUDE_LOCAL_DESKTOP_RESOURCES: resources,
      CLAUDE_LOCAL_ARTIFACT_ROOT: artifacts,
      CLAUDE_LOCAL_REMOTE_CONTROL: "1",
      CLAUDE_LOCAL_REMOTE_PORT: "0",
      CLAUDE_LOCAL_QUICK_WRITE: "1",
      CLAUDE_LOCAL_SKILLS_ROOT: path.join(root, "skills"),
      CLAUDE_LOCAL_INSTANCE_ID: "gateway-fixture",
      CLAUDE_LOCAL_GATEWAY_URL: `http://127.0.0.1:${upstream.address().port}${prefix}`,
      CLAUDE_LOCAL_GATEWAY_KEY: "fixture-key",
      CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN: "fixture-client",
      CLAUDE_LOCAL_GATEWAY_MODEL: "fixture-model",
      CLAUDE_LOCAL_READY_FILE: ready,
      ...(!isolated && { CLAUDE_LOCAL_STATE_FILE: state }),
      CLAUDE_LOCAL_CACHE_DIR: path.join(root, "cache"),
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  const done = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  });
  let receipt;
  for (let retry = 0; retry < 300 && !receipt && child.exitCode === null; retry++) {
    receipt = await fs.readFile(ready, "utf8").then(JSON.parse, () => null);
    if (!receipt) await delay(15);
  }
  assert.ok(receipt, stderr);
  assert.equal(receipt.pid, child.pid);
  assert.equal(receipt.instanceId, "gateway-fixture");

  return { root, resources, artifacts, state, original, receipt, child, done, requests, stderr: () => stderr };
}

async function exerciseGateway(t, format, prefix, isolated = false) {
  const { root, resources, artifacts, state, original, receipt, child, done, requests, stderr } =
    await startGatewayFixture(t, format, prefix, isolated);

  // 健康检查与非网关路由。
  const endpoint = `http://127.0.0.1:${receipt.port}`;
  const health = await fetch(`${endpoint}/__codex_claude_local/health`);
  assert.equal((await health.json()).gatewayOnly, true);
  assert.equal(receipt.gatewayOnly, true);
  for (const [method, route] of [
    ["GET", "/mcp-oauth-callback"], ["GET", "/api/claude_cli/bootstrap"], ["GET", "/api/claude_code/policy_limits"],
    ["POST", "/api/artifacts/mcp"], ["GET", "/__claude_local/artifacts/test/raw"], ["HEAD", "/__claude_local/artifacts/test/raw"],
    ["GET", "/api/frame/contract/latest"], ["GET", "/v1/code/channels"], ["POST", "/v1/code/channels"],
    ["GET", "/__codex_claude_local/remote"], ["POST", "/v1/environments/bridge"], ["GET", "/api/organizations/local/skills/list-skills"],
    ["GET", "/api/desktop/features"],
  ]) {
    const denied = await fetch(endpoint + route, { method });
    assert.equal(denied.status, 403, method + " " + route);
    await denied.arrayBuffer();
    const missing = await fetch(endpoint + route, { method, headers: { "x-api-key": "fixture-client" } });
    assert.equal(missing.status, 404, method + " " + route);
    await missing.arrayBuffer();
  }
  assert.deepEqual(await fs.readdir(resources), []);
  await assert.rejects(fs.stat(artifacts), { code: "ENOENT" });
  // 客户端令牌、模型列表与本地计数。
  const auth = { authorization: "Bearer fixture-client", "content-type": "application/json", "anthropic-beta": "oauth-test,allowed-beta" };
  const models = await fetch(endpoint + "/v1/models", { headers: auth });
  assert.ok((await models.json()).data.some((model) => model.id === "fixture-model"));
  const count = await fetch(endpoint + "/v1/messages/count_tokens", { method: "POST", headers: auth, body: "{}" });
  assert.equal((await count.json()).input_tokens, 1);
  assert.equal(requests.length, 0);
  const unauthorized = await fetch(`${endpoint}/v1/models`, { headers: { "x-api-key": "fixture-key" } });
  assert.equal(unauthorized.status, 403);
  await unauthorized.arrayBuffer();
  // 两种上游协议都支持普通与流式响应。
  for (const stream of [false, true]) {
    const response = await fetch(endpoint + "/v1/messages?beta=true", {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "fixture-model", max_tokens: 5, stream, messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(response.status, 200);
    if (stream) {
      const events = await response.text();
      assert.match(events, /event: message_start/);
      assert.match(events, /Hello/);
      assert.match(events, /event: message_stop/);
    } else {
      const message = await response.json();
      assert.equal(message.type, "message");
      if (format === "anthropic") assert.equal(message.id, "fixture");
      else assert.equal(message.content[0].text, "Hello");
    }
    const sent = requests.at(-1);
    assert.equal(sent.path, format === "anthropic" ? "/v1/messages?beta=true" : prefix + "/responses");
    assert.equal(sent.method, "POST");
    assert.equal(sent.bearer, "Bearer fixture-key");
    assert.equal(sent.key, format === "anthropic" ? "fixture-key" : undefined);
    assert.equal(sent.beta, format === "anthropic" ? "allowed-beta" : undefined);
    assert.equal(sent.body.model, "fixture-model");
    if (format === "openai_responses") assert.ok(sent.body.input);
  }
  assert.equal(requests.length, 2);

  const screenshot = { type: "image", source: { type: "base64", media_type: "image/webp",
    data: "UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQmz70vP+BiOh/AAA=" } };
  const replay = await fetch(endpoint + "/v1/messages", {
    method: "POST", headers: auth,
    body: JSON.stringify({ model: "fixture-model", max_tokens: 64, messages: [
      { role: "user", content: [screenshot] }, { role: "assistant", content: "OK" },
      { role: "user", content: "/compact" },
    ] }),
  });
  assert.equal(replay.status, 200, await replay.text());
  const replayed = requests.at(-1).body;
  if (format === "anthropic") assert.deepEqual(replayed.messages[0].content[0], screenshot);
  else assert.match(replayed.input[0].content[0].image_url, /^data:image\/jpeg;base64,\/9j\//);

  // 3p 网关在 Anthropic 与 OpenAI Responses 两种协议下都会剔除计费头，仅 cch 不同时上游报文逐字节一致（#72）。
  const promptBlock = { type: "text", text: "Stable system prompt", cache_control: { type: "ephemeral" } };
  for (const [headerName, cch] of [["x-anthropic-billing-header", "11111"], ["x-anthropic-billing-hdr", "22222"]]) {
    const res = await fetch(endpoint + "/v1/messages", {
      method: "POST", headers: auth,
      body: JSON.stringify({
        model: "fixture-model", max_tokens: 16,
        system: [{ type: "text", text: `${headerName}: cc_version=2.1.355; cch=${cch};` }, promptBlock],
        messages: [{ role: "user", content: "cache check" }],
      }),
    });
    assert.equal(res.status, 200, await res.text());
  }
  const [cached1, cached2] = requests.slice(-2);
  assert.equal(cached1.raw, cached2.raw);
  if (format === "anthropic") assert.deepEqual(cached1.body.system, [promptBlock]);
  else assert.equal(cached1.body.instructions, "Stable system prompt");

  // system 只有计费头时，剔除后省略 system / instructions。
  const billingOnly = await fetch(endpoint + "/v1/messages", {
    method: "POST", headers: auth,
    body: JSON.stringify({
      model: "fixture-model", max_tokens: 16,
      system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355; cch=33333;" }],
      messages: [{ role: "user", content: "only billing" }],
    }),
  });
  assert.equal(billingOnly.status, 200, await billingOnly.text());
  const onlySent = requests.at(-1).body;
  if (format === "anthropic") assert.equal("system" in onlySent, false);
  else assert.equal("instructions" in onlySent, false);

  // 拒绝隧道，验证 stdin 关闭后进程退出且用户文件未改变。
  const tunneled = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port: receipt.port, method: "CONNECT", path: "claude.ai:443" });
    request.on("connect", (_response, socket) => { socket.destroy(); resolve(true); });
    request.on("error", (error) => error.code === "ECONNRESET" ? resolve(false) : reject(error));
    request.end();
  });
  assert.equal(tunneled, false);
  child.stdin.end();
  assert.deepEqual(await done, [0, null], stderr());
  assert.doesNotMatch(stderr(), /UNEXPECTED_FS/);
  assert.deepEqual(await fs.readFile(state), original);
  for (const directory of [artifacts, path.join(root, "frame-runtime"), path.join(root, "project-files"), path.join(root, "skills"), path.join(root, "remote-bridge-state.json")]) {
    await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  }
}
