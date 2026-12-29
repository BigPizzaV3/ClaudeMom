import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { decode, get, asMsg, asStr, ld, vi } from "./rpc.mjs";
import { createOfficialAssets, loadCoworkSystemPrompt } from "./official-assets.mjs";
import { createStateStore } from "./page-state.mjs";
import { createGatewayStreamParser, dropUnroutedModels, gatewayBetaHeader, gatewayBody, gatewayHttpError, isLocalNetworkHost, isPrivateFile, gatewayModel, gatewayTarget, localSessionKey, mergePoolModels, modelLabel, modelSelectors, modelWindow, opencodeSessionHeaders, planProfile, requestSessionId, runtimeConfig } from "./runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const caDir = process.env.CLAUDE_LOCAL_TEST_CA ?? path.join(here, "ca");
const modelIds = ["alpha/claude-opus-4-6", "beta/gpt-6", "gamma/grok-4", "alpha/shared", "beta/shared"];
const modelWindows = {
  [modelIds[0]]: 1_000_000, [modelIds[1]]: 1_100_000, [modelIds[2]]: 256_000,
  [modelIds[3]]: 128_000, [modelIds[4]]: 512_000,
};
let root;
let gateway;
let gatewayPort;
let service;
const received = [];

function writeAsar(resourcesDir, members) {
  const tree = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [member, source] of Object.entries(members)) {
    const body = Buffer.from(source);
    const parts = member.split("/");
    let directory = tree.files;
    for (const part of parts.slice(0, -1)) {
      directory[part] ??= { files: {} };
      directory = directory[part].files;
    }
    directory[parts.at(-1)] = { size: body.length, offset: String(offset) };
    bodies.push(body);
    offset += body.length;
  }
  const json = Buffer.from(JSON.stringify(tree));
  const paddedJsonSize = Math.ceil(json.length / 4) * 4;
  const headerSize = 8 + paddedJsonSize;
  const payloadStart = 8 + headerSize;
  const prefix = Buffer.alloc(payloadStart);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(4 + paddedJsonSize, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, "ion-dist.asar"), Buffer.concat([prefix, ...bodies]));
}

async function request(instance, pathname, { host, body, type = "application/json", method = body === undefined ? "GET" : "POST", extraHeaders = {}, auth = true } = {}) {
  const raw = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const headers = {
    ...(raw ? { "content-type": type, "content-length": raw.length } : {}),
    ...(auth && pathname !== "/__codex_claude_local/health" ? { authorization: "Bearer test-local-gateway-token" } : {}),
    ...extraHeaders,
  };
  let agent;
  if (host) {
    const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: `${host}:443` });
    connect.end();
    const [response, socket] = await once(connect, "connect");
    assert.equal(response.statusCode, 200);
    const secure = tls.connect({ socket, servername: host, ca: fs.readFileSync(path.join(caDir, "ca.pem")) });
    await once(secure, "secureConnect");
    agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => secure;
  }
  try {
    return await new Promise((resolve, reject) => {
      const req = (host ? https : http).request({
        hostname: host || "127.0.0.1", port: host ? 443 : instance.port,
        path: pathname, method, headers, ...(agent ? { agent } : {}),
      }, (res) => {
        const chunks = [];
        res.on("error", reject);
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode, bytes,
            headers: res.headers,
            json: String(res.headers["content-type"]).includes("json") ? JSON.parse(bytes.toString("utf8")) : null,
          });
        });
      });
      req.on("error", (error) => reject(new Error(`${method} ${pathname}: ${error.message}\n${service?.output?.() ?? ""}`)));
      req.end(raw);
    });
  } finally {
    agent?.destroy();
  }
}

async function start(extra = {}, runtimeDir = path.join(root, "runtime")) {
  // 代理收到请求后还会延迟回写就绪文件，不能让常驻实例覆盖临时实例的启动记录。
  const instanceId = `managed-test-${crypto.randomUUID()}`;
  const ready = path.join(root, `${instanceId}.json`);
  const child = spawn(process.execPath, [path.join(runtimeDir, "proxy.mjs"), "--port", "0", "--mode", "mock", "--log", "0", "--ca", caDir], {
    env: {
      ...process.env,
      CLAUDE_LOCAL_MANAGED: "1",
      CLAUDE_LOCAL_DESKTOP_RESOURCES: path.join(root, "desktop-resources"),
      CLAUDE_LOCAL_READY_FILE: ready,
      CLAUDE_LOCAL_INSTANCE_ID: instanceId,
      CLAUDE_LOCAL_STATE_FILE: path.join(root, "state.json"),
      CLAUDE_LOCAL_ARTIFACT_ROOT: path.join(root, "artifacts"),
      CLAUDE_LOCAL_FRAME_ROOT: path.join(root, "frame-runtime"),
      CLAUDE_LOCAL_SKILLS_ROOT: path.join(root, "skills"),
      CLAUDE_LOCAL_SKILLS_SOURCES: "[]",
      CLAUDE_LOCAL_CACHE_DIR: path.join(root, "cache"),
      CLAUDE_LOCAL_WEB_I18N_DIR: path.join(root, "catalogs"),
      CLAUDE_LOCAL_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}/gw/desktop`,
      CLAUDE_LOCAL_GATEWAY_KEY: "test-local-gateway-token",
      CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0],
      CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
      CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify(modelWindows),
      CLAUDE_LOCAL_LOCALIZATION: "1",
      CLAUDE_LOCAL_VOICE_INPUT: "0",
      CLAUDE_LOCAL_COMPUTER_USE: "0",
      CLAUDE_LOCAL_BACKGROUND_MODE: "0",
      ...extra,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
  for (let count = 0; count < 500; count++) {
    if (child.exitCode !== null) throw new Error(`Managed fixture exited: ${output}`);
    try {
      const receipt = JSON.parse(fs.readFileSync(ready, "utf8"));
      if (receipt.instanceId === instanceId) {
        assert.equal(receipt.pid, child.pid);
        assert.ok(receipt.port > 0);
        return { ...receipt, ready, child, closed, output: () => output };
      }
    } catch {}
    await delay(10);
  }
  child.kill("SIGTERM");
  await closed;
  throw new Error(`Managed fixture did not become ready: ${output}`);
}

async function stop(instance, signal = false) {
  if (!instance || instance.child.exitCode !== null) return;
  if (signal) instance.child.kill("SIGTERM");
  else instance.child.stdin.end();
  const result = await Promise.race([instance.closed, delay(5000).then(() => { throw new Error("Managed fixture did not exit"); })]);
  assert.equal(result[0], 0);
}

const header = (conv) => ld(1, Buffer.concat([ld(1, Buffer.concat([ld(1, "test-session"), vi(2, 1)])), ld(2, conv)]));
const send = (conv, prompt, model) => Buffer.concat([
  header(conv),
  ld(2, Buffer.concat([
    ld(1, `user-${crypto.randomUUID()}`), ld(2, `assistant-${crypto.randomUUID()}`), ld(3, prompt),
    ...(model ? [ld(7, ld(2, model))] : []),
  ])),
]);

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-managed-"));
  writeAsar(path.join(root, "desktop-resources"), {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><link rel="preload" href="/assets/v1/main.js"><script>window.fixtureAppStarted = true;</script><script type="module" src="/assets/v1/main.js"></script></head><body><div id="root"></div></body></html>',
    "frame-shell.html": '<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="frame-slot"></div></body></html>',
    "assets/v1/main.js": "export const localOfficialAsset = true;",
    "i18n/en-US.json": JSON.stringify({ greeting: "Hello" }),
    "i18n/dynamic/en-US.json": JSON.stringify({ dynamic: "Hello" }),
    "images/icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    "audio/tone.mp3": Buffer.from([0x49, 0x44, 0x33]),
  });
  const installed = process.env.CLAUDE_LOCAL_TEST_INSTALLED_RUNTIME;
  if (installed) {
    fs.cpSync(installed, path.join(root, "runtime"), { recursive: true });
  } else {
    const backend = fs.readFileSync(path.join(here, "../src/backend.rs"), "utf8");
    const manifests = [...backend.matchAll(/^.*const \w*ASSETS: [^\n]*= &\[([\s\S]*?)^\];/gm)];
    assert.ok(manifests.length, "missing Rust runtime asset manifest");
    for (const [, name, source] of manifests.map(m => m[1]).join("\n").matchAll(/\(\s*"([^"]+)"\s*,\s*include_bytes!\(\s*"([^"]+)"\s*\)\s*,?\s*\)/g)) {
      const dest = path.join(root, "runtime", name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.resolve(here, "../src", source), dest);
    }
  }
  fs.mkdirSync(path.join(root, "runtime", "mock", "api"), { recursive: true });
  fs.writeFileSync(path.join(root, "runtime", "mock", "bootstrap.json"), JSON.stringify({ privateFixture: "must-not-leak" }));
  fs.writeFileSync(path.join(root, "runtime", "mock", "api", "account_profile.json"), JSON.stringify({ privateFixture: "must-not-leak" }));
  fs.mkdirSync(path.join(root, "catalogs"), { recursive: true });
  fs.writeFileSync(path.join(root, "catalogs", "zh-Hans.json"), JSON.stringify({ message: "translated" }));
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  fs.writeFileSync(path.join(root, "cache", "private-recorded.json"), JSON.stringify({ url: "claude.ai/edge-api/bootstrap", status: 200 }));
  fs.writeFileSync(path.join(root, "cache", "private-recorded"), JSON.stringify({ privateFixture: "must-not-leak" }));
  const oldLoginKey = crypto.createHash("sha1").update("claude.ai/login").digest("hex");
  fs.writeFileSync(path.join(root, "cache", oldLoginKey), "<html>stale private login shell</html>");
  fs.writeFileSync(path.join(root, "cache", `${oldLoginKey}.json`), JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: "claude.ai/login" }));
  gateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    received.push({ path: req.url, headers: req.headers, raw, body: raw ? JSON.parse(raw) : null });
    // 用最后一条用户消息挑选上游的「坏」行为，模拟各家网关不规范的回法。
    const last = raw ? JSON.parse(raw).messages?.at(-1)?.content : null;
    if (last === "case:http-401") {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
    }
    if (last === "case:stream-error") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
    }
    if (last === "case:crlf") {
      // CRLF 分隔、`\r` 和 `\n` 落在两个包里、中文字符被拆开、最后不发 message_stop。
      const text = Buffer.from('event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"换行"}}\r\n\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" ok"}}\r\n\r\n');
      const split = text.indexOf("换") + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(text.subarray(0, split));
      res.write(text.subarray(split, text.indexOf("\r\n\r\n") + 1));
      return res.end(text.subarray(text.indexOf("\r\n\r\n") + 1));
    }
    if (last === "case:json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "whole json reply" }] }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"gateway reply"}}\n\ndata: {"type":"message_stop"}\n\n');
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  gatewayPort = gateway.address().port;
  service = await start();
});

after(async () => {
  await stop(service);
  gateway?.closeAllConnections();
  await new Promise((resolve) => gateway?.close(resolve));
});

test("managed startup retries a temporarily locked ready file before any client connects", async () => {
  const hook = path.join(root, "lock-ready.cjs");
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.env.CLAUDE_LOCAL_READY_FILE) {
        fs.renameSync = rename;
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      }
      return rename(from, to);
    };
  `);
  const instance = await start({ NODE_OPTIONS: `--require=${JSON.stringify(hook)}` });
  try {
    const health = await request(instance, "/__codex_claude_local/health");
    assert.equal(health.json.instanceId, instance.instanceId);
    assert.match(instance.output(), /EPERM/);
    assert.doesNotMatch(instance.output(), /test-local-gateway-token/);
  } finally {
    await stop(instance);
  }
});

test("installed templates skip cache enumeration while explicit recordings retain cached translations", async () => {
  const runtimeDir = path.join(root, "cache-test-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  const cache = path.join(runtimeDir, ".cache");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "locale.json"), JSON.stringify({ url: "claude.ai/i18n/s/zh-Hans.json?v=1", status: 200 }));
  fs.writeFileSync(path.join(cache, "locale"), JSON.stringify({ message: "recorded" }));
  const hook = path.join(root, "track-cache.cjs");
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const list = fs.readdirSync;
    fs.readdirSync = (dir, ...args) => {
      if (require('node:path').basename(dir) === '.cache') fs.writeFileSync(dir + '.scanned', '1');
      return list(dir, ...args);
    };
  `);
  for (const explicit of [false, true]) {
    const instance = await start({
      NODE_OPTIONS: `--require=${JSON.stringify(hook)}`,
      CLAUDE_LOCAL_CACHE_DIR: cache,
      CLAUDE_LOCAL_RECORDED_DIR: explicit ? runtimeDir : "",
    }, runtimeDir);
    try {
      assert.equal(fs.existsSync(`${cache}.scanned`), explicit);
      const catalog = await request(instance, "/i18n/s/zh-Hans.json", { host: "claude.ai" });
      assert.equal(catalog.json.message, explicit ? "recorded" : "translated");
    } finally {
      await stop(instance);
    }
  }
});

test("managed readiness reports an assigned port and health polling is not client traffic", async () => {
  const first = await request(service, "/__codex_claude_local/health");
  const second = await request(service, "/__codex_claude_local/health");
  assert.equal(first.json.instanceId, service.instanceId);
  assert.equal(first.json.pid, service.child.pid);
  assert.equal(first.json.port, service.port);
  assert.equal(first.json.lastClientAt, null);
  assert.equal(second.json.lastClientAt, null);
  assert.equal(Object.hasOwn(first.json, "token"), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(service.ready).mode & 0o777, 0o600);
  await request(service, "/api/bootstrap", { host: "claude.ai" });
  const active = await request(service, "/__codex_claude_local/health");
  assert.equal(typeof active.json.lastClientAt, "string");
});

test("the legacy managed proxy still serves 3p bootstrap and policy routes", async () => {
  const health = await request(service, "/__codex_claude_local/health");
  assert.equal(health.json.gatewayOnly, false);
  const bootstrap = await request(service, "/api/claude_cli/bootstrap");
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.json.enabled, true);
  const policy = await request(service, "/api/claude_code/policy_limits");
  assert.equal(policy.status, 200);
  assert.deepEqual(policy.json.restrictions, {});
});

test("fresh managed profile serves the installed official shell and bounded ASAR resources", async () => {
  const resources = createOfficialAssets(path.join(root, "desktop-resources"));
  assert.equal(resources.buildId, "fixture-build");
  assert.deepEqual(resources.i18nLocales, ["en-US"]);
  assert.equal(resources.read("/assets/%2e%2e%2fi18n/s/zh-Hans.json"), null);
  assert.equal(resources.read("/assets%2fv1/main.js"), null);
  resources.close();

  const shell = await request(service, "/new", { host: "claude.ai" });
  assert.equal(shell.status, 200);
  const shellHtml = shell.bytes.toString("utf8");
  assert.match(shellHtml, /data-build-id="fixture-build"/);
  assert.doesNotMatch(shellHtml, /stale private login shell/);
  assert.match(shellHtml, /<meta name="i18n-catalogs" data-i18n-catalogs="en-US:local\.local,zh-Hans:local\.local">/);
  // 前端按 locale:基础.动态 两段解析版本号（三段会整张表解析失败，界面退回英文）。
  const catalogs = shellHtml.match(/data-i18n-catalogs="([^"]+)"/)[1].split(",");
  assert.ok(catalogs.every((entry) => /^([\w-]+):([\w-]+)\.([\w-]+)$/.test(entry)), catalogs.join(","));
  const shimIndex = shellHtml.indexOf('<script src="/__codex_plus/claude-localization.js"></script>');
  const firstAppScript = shellHtml.indexOf("<script>");
  assert.ok(shellHtml.indexOf('name="i18n-catalogs"') < firstAppScript);
  assert.ok(shimIndex > shellHtml.indexOf('<meta charset="UTF-8">'));
  assert.ok(shimIndex < firstAppScript);
  assert.equal(shell.headers["content-security-policy"], undefined);

  const shim = await request(service, "/__codex_plus/claude-localization.js", { host: "claude.ai" });
  assert.equal(shim.status, 200);
  assert.equal(shim.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(shim.headers["x-content-type-options"], "nosniff");
  assert.equal(shim.headers["cache-control"], "no-store");
  assert.deepEqual(shim.bytes, fs.readFileSync(path.join(root, "runtime", "page-shim.js")));
  assert.match(shim.bytes.toString("utf8"), /spa:locale/);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", {
    host: "claude.ai", method: "HEAD",
  })).status, 200);
  assert.equal((await request(service, "/__codex_plus/other.js", { host: "claude.ai" })).status, 404);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", {
    host: "claude.ai", method: "POST", body: {},
  })).status, 404);

  const route = await request(service, "/settings/general", { host: "claude.ai" });
  assert.equal(route.status, 200);
  const routeHtml = route.bytes.toString("utf8");
  assert.match(routeHtml, /data-build-id="fixture-build"/);
  assert.equal([...routeHtml.matchAll(/<script src="\/__codex_plus\/claude-localization\.js"><\/script>/g)].length, 1);

  for (const [host, pathname] of [
    ["claude.ai", "/i18n/zh-Hans.json?v=1.1"],
    ["claude.ai", "/i18n/dynamic/zh-Hans.json?v=1.1"],
    ["assets-proxy.anthropic.com", "/claude-ai/v2/i18n/zh-Hans.json?v=1.1"],
    ["assets-proxy.anthropic.com", "/claude-ai/v2/i18n/dynamic/zh-Hans.json?v=1.1"],
  ]) {
    const catalog = await request(service, pathname, { host });
    assert.equal(catalog.status, 200, `${host}${pathname}: ${catalog.bytes.toString("utf8").slice(0, 160)}`);
    assert.deepEqual(catalog.json, host === "claude.ai" && pathname.includes("/dynamic/")
      || host === "assets-proxy.anthropic.com" && pathname.includes("/dynamic/")
      ? {}
      : { message: "translated" });
    assert.equal(host === "assets-proxy.anthropic.com" ? catalog.headers["access-control-allow-origin"] : undefined,
      host === "assets-proxy.anthropic.com" ? "*" : undefined);
  }

  const asset = await request(service, "/assets/v1/main.js", { host: "claude.ai" });
  assert.equal(asset.status, 200);
  assert.equal(asset.bytes.toString("utf8"), "export const localOfficialAsset = true;");
  assert.match(asset.bytes.toString("utf8"), /localOfficialAsset/);
  const cdnAsset = await request(service, "/claude-ai/v2/assets/v1/main.js", { host: "assets-proxy.anthropic.com" });
  assert.equal(cdnAsset.status, 200);
  assert.equal(cdnAsset.bytes.toString("utf8"), asset.bytes.toString("utf8"));
  const missing = await request(service, "/assets/v1/missing.js", { host: "claude.ai" });
  assert.equal(missing.status, 404);

  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.gated_imports_build_id, "fixture-build");
});

test("installed template fetches the first shell through the configured upstream proxy, then replays it", async () => {
  // 后端 install_assets 会写入内嵌模板（mock/.codex-plus-template）：模板数据配线上外壳写穿缓存。
  // 受限地区直连 claude.ai 会被 302，首次抓外壳要经后端传入的出站代理（CONNECT 隧道）。
  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  upstreamProxy.unref();
  const runtimeDir = path.join(root, "template-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  const env = {
    CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  };
  const fresh = await start(env, runtimeDir);
  try {
    const shell = await request(fresh, "/settings/general", { host: "claude.ai" });
    assert.notEqual(shell.status, 200, "代理拒绝时不能假装拿到了外壳");
    assert.deepEqual(connects, ["claude.ai:443"], "首次外壳经出站代理去 claude.ai");
  } finally {
    await stop(fresh);
  }

  // 录制（或已写穿）的外壳在场时直接回放，不再联网。
  connects.length = 0;
  const shellKey = crypto.createHash("sha1").update("claude.ai/epitaxy").digest("hex");
  fs.mkdirSync(path.join(runtimeDir, ".cache"), { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, ".cache", shellKey), `<html data-build-id="recorded">${"x".repeat(5000)}</html>`);
  fs.writeFileSync(path.join(runtimeDir, ".cache", `${shellKey}.json`), JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: "claude.ai/epitaxy" }));
  const recorded = await start(env, runtimeDir);
  try {
    const shell = await request(recorded, "/settings/general", { host: "claude.ai" });
    assert.equal(shell.status, 200);
    assert.match(shell.bytes.toString("utf8"), /data-build-id="recorded"/);
    assert.deepEqual(connects, []);
  } finally {
    await stop(recorded);
    upstreamProxy.close();
  }
});

test("installed templates come in recorded versions and the chosen one is used, newest by default", async () => {
  const runtimeDir = path.join(root, "versioned-template-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  const mock = path.join(runtimeDir, "mock");
  fs.rmSync(mock, { recursive: true, force: true });
  fs.mkdirSync(mock, { recursive: true });
  fs.writeFileSync(path.join(mock, ".codex-plus-template"), "");
  for (const [build, time] of [["older-build", 1794046356], ["newer-build", 1794603257]]) {
    fs.mkdirSync(path.join(mock, build, "api"), { recursive: true });
    fs.writeFileSync(path.join(mock, build, "bootstrap.json"), JSON.stringify({ gated_imports_build_id: build, gated_imports: {} }));
    fs.writeFileSync(path.join(mock, build, "shell.html"),
      `<!doctype html><html data-build-id="${build}" data-build-timestamp="${time}"><head></head><body>${build} ${"s".repeat(5000)}</body></html>`);
  }
  const served = async (extra) => {
    const instance = await start({ CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"), ...extra }, runtimeDir);
    try {
      const bootstrap = (await request(instance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
      const shell = (await request(instance, "/new", { host: "claude.ai", extraHeaders: { accept: "text/html" } })).bytes.toString("utf8");
      return { bootstrap: bootstrap.gated_imports_build_id, shell: shell.match(/data-build-id="([^"]+)"/)?.[1] };
    } finally {
      await stop(instance);
    }
  };
  assert.deepEqual(await served({}), { bootstrap: "newer-build", shell: "newer-build" }, "没选时用最新的");
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "older-build" }), { bootstrap: "older-build", shell: "older-build" });
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "retired-build" }), { bootstrap: "newer-build", shell: "newer-build" }, "选的版本下架了就用最新的");
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "../older-build" }), { bootstrap: "newer-build", shell: "newer-build" }, "只认版本目录名");
});

test("installed template with its own shell never serves an online or cached shell of another build", async () => {
  // 新用户没有缓存时会从 claude.ai 拉到当前线上版本，与按旧版本录制的模板对不上（界面错乱、Code 页卡住）。
  // 模板自带同一次录制的外壳时，主站页面导航一律用它；已经缓存了线上新版本的老用户也恢复。
  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const runtimeDir = path.join(root, "template-shell-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "shell.html"), `<!doctype html><html data-build-id="template-build"><head></head><body>${"t".repeat(5000)}</body></html>`);
  // 缓存里已经有线上新版本的外壳（之前没有模板外壳时写穿的）。
  const cacheDir = path.join(runtimeDir, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const key of ["claude.ai/epitaxy", "claude.ai/login"]) {
    const file = path.join(cacheDir, crypto.createHash("sha1").update(key).digest("hex"));
    fs.writeFileSync(file, `<html data-build-id="online-build">${"o".repeat(5000)}</html>`);
    fs.writeFileSync(`${file}.json`, JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: key }));
  }
  const instance = await start({
    CLAUDE_LOCAL_CACHE_DIR: cacheDir,
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  }, runtimeDir);
  try {
    for (const pathname of ["/new", "/epitaxy", "/settings/general", "/chat/abc"]) {
      // Claude 加载主界面 /epitaxy 时 Accept 不带 text/html：两种都要用模板外壳。
      for (const accept of ["text/html", "*/*"]) {
        const shell = await request(instance, pathname, { host: "claude.ai", extraHeaders: { accept } });
        assert.equal(shell.status, 200, `${pathname} (${accept})`);
        assert.match(shell.bytes.toString("utf8"), /data-build-id="template-build"/, `${pathname} (${accept})`);
      }
    }
    const root302 = await request(instance, "/", { host: "claude.ai", extraHeaders: { accept: "text/html" } });
    assert.equal(root302.status, 302);
    // 接口请求不受影响。
    const bootstrap = await request(instance, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(bootstrap.status, 200);
    assert.ok(bootstrap.json);
    assert.deepEqual(connects, [], "模板自带外壳时不去线上抓");
  } finally {
    await stop(instance);
    upstreamProxy.close();
  }
});

test("upstream fetches share a bounded, reused connection pool through the upstream proxy", async () => {
  // 首次启动要补拉上千个资源：之前每个请求单独 CONNECT 一条隧道，代理软件里刷出上千条 node 连接。
  const tlsServer = https.createServer({
    key: fs.readFileSync(path.join(caDir, "server.key")),
    cert: fs.readFileSync(path.join(caDir, "server.crt")),
  }, async (req, res) => {
    await delay(20);
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    res.end(`// ${req.url}`);
  });
  tlsServer.listen(0, "127.0.0.1");
  await once(tlsServer, "listening");
  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket, head) => {
    connects.push(req.url);
    socket.on("error", () => {});
    const target = net.connect(tlsServer.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_CACHE_DIR: path.join(root, "pool-cache"),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
    NODE_EXTRA_CA_CERTS: path.join(caDir, "ca.pem"),
  });
  try {
    // 本机资源包里没有的 CDN 资源会转发上游。
    const fetchAsset = (name) => request(instance, `/claude-ai/v2/assets/v1/${name}.js`, { host: "assets-proxy.anthropic.com" });
    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => fetchAsset(`burst-${i}`)));
    for (const [i, response] of burst.entries()) {
      assert.equal(response.status, 200);
      assert.equal(response.bytes.toString("utf8"), `// /claude-ai/v2/assets/v1/burst-${i}.js`);
    }
    assert.ok(connects.length <= 16, `60 个并发请求开了 ${connects.length} 条隧道，应不超过 16`);
    assert.ok(connects.every((target) => target === "assets-proxy.anthropic.com:443"));
    const opened = connects.length;
    for (let i = 0; i < 40; i++) assert.equal((await fetchAsset(`later-${i}`)).status, 200);
    assert.equal(connects.length, opened, "之后的请求复用已有连接，不再新开隧道");
    // 同一条复用的连接上跑过几十个请求，不能每次都往 socket 上叠监听器（#16 看到过这个警告）。
    assert.equal(instance.output().includes("MaxListenersExceededWarning"), false, instance.output());
  } finally {
    await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
    tlsServer.closeAllConnections();
    tlsServer.close();
  }
});

test("loadCoworkSystemPrompt extracts the cowork prompt from app.asar", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-app-"));
  try {
    fs.writeFileSync(path.join(dir, "app.asar"), [
      ' '.repeat(1024 * 1024 - 24),
      'var t = `<application_details>\\nClaude is operating as an agent inside the Claude desktop app.\\nUse \\`file tools\\`.\\nLiteral: \\\\n and \\${text}. \\u2192 \\u{1F600}\\n</application_details>`;',
      "module.exports = t;",
    ].join("\n"));
    assert.equal(
      loadCoworkSystemPrompt(dir),
      [
        "<application_details>",
        "Claude is operating as an agent inside the Claude desktop app.",
        "Use `file tools`.",
        "Literal: \\n and ${text}. → 😀",
        "</application_details>",
      ].join("\n"),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCoworkSystemPrompt returns an empty string when the prompt is unavailable", () => {
  assert.equal(loadCoworkSystemPrompt(""), "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-app-"));
  try {
    assert.equal(loadCoworkSystemPrompt(dir), "");
    fs.writeFileSync(path.join(dir, "app.asar"), "no prompt here");
    assert.equal(loadCoworkSystemPrompt(dir), "");
    const prefix = '`<application_details>\\nClaude is operating as an agent inside the Claude desktop app.';
    for (const tail of ["unfinished", "${dynamic}`", "x".repeat(256 * 1024) + "`"]) {
      fs.writeFileSync(path.join(dir, "app.asar"), prefix + tail);
      assert.equal(loadCoworkSystemPrompt(dir), "");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unpacked ion-dist directory is served when the Claude build ships no ASAR", async () => {
  // 部分 Claude 版本把前端解包成 resources/ion-dist/，没有 ion-dist.asar（issue #5）。
  const resourcesDir = path.join(root, "unpacked-resources");
  const dist = path.join(resourcesDir, "ion-dist");
  fs.mkdirSync(path.join(dist, "assets", "v1"), { recursive: true });
  fs.mkdirSync(path.join(dist, "i18n", "dynamic"), { recursive: true });
  fs.mkdirSync(path.join(dist, "private"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), '<!doctype html><html data-build-id="unpacked-build"><head></head><body></body></html>');
  fs.writeFileSync(path.join(dist, "assets", "v1", "main.js"), "export const unpacked = true;");
  fs.writeFileSync(path.join(dist, "i18n", "en-US.json"), "{}");
  fs.writeFileSync(path.join(dist, "i18n", "dynamic", "en-US.json"), "{}");
  fs.writeFileSync(path.join(dist, "secret.txt"), "must-not-leak");
  fs.writeFileSync(path.join(dist, "private", "x.js"), "must-not-leak");
  let linked = false;
  try {
    fs.symlinkSync(path.join(dist, "secret.txt"), path.join(dist, "assets", "v1", "link.js"));
    linked = true;
  } catch { /* Windows 无权限建符号链接时跳过这一项 */ }

  const resources = createOfficialAssets(resourcesDir);
  try {
    assert.equal(resources.buildId, "unpacked-build");
    assert.deepEqual(resources.i18nLocales, ["en-US"]);
    assert.equal(resources.archivePath, fs.realpathSync(dist));
    const asset = resources.read("/assets/v1/main.js");
    assert.equal(asset.body.toString("utf8"), "export const unpacked = true;");
    assert.equal(asset.contentType, "text/javascript; charset=utf-8");
    assert.equal(resources.read("/index.html").isHtml, true);
    assert.equal(resources.read("/secret.txt"), null);
    assert.equal(resources.read("/private/x.js"), null);
    assert.equal(resources.read("/assets/%2e%2e%2fsecret.txt"), null);
    assert.equal(resources.read("/assets/../secret.txt"), null);
    if (linked) assert.equal(resources.read("/assets/v1/link.js"), null);
    // 运行中被删掉的文件按缺失处理，不抛错。
    fs.rmSync(path.join(dist, "assets", "v1", "main.js"));
    assert.equal(resources.read("/assets/v1/main.js"), null);
  } finally {
    resources.close();
  }

  // asar 与目录都在时以 asar 为准；两者都没有时报出清楚的错误。
  const both = path.join(root, "both-resources");
  fs.cpSync(resourcesDir, both, { recursive: true, verbatimSymlinks: true });
  fs.copyFileSync(path.join(root, "desktop-resources", "ion-dist.asar"), path.join(both, "ion-dist.asar"));
  const preferred = createOfficialAssets(both);
  assert.equal(preferred.buildId, "fixture-build");
  preferred.close();
  const empty = path.join(root, "empty-resources");
  fs.mkdirSync(empty, { recursive: true });
  assert.throws(() => createOfficialAssets(empty), /neither ion-dist\.asar nor ion-dist/);

  // 整个托管代理用解包目录也能起来，并回官方外壳。
  fs.writeFileSync(path.join(dist, "assets", "v1", "main.js"), "export const unpacked = true;");
  const instance = await start({ CLAUDE_LOCAL_DESKTOP_RESOURCES: resourcesDir });
  try {
    const shell = await request(instance, "/new", { host: "claude.ai" });
    assert.equal(shell.status, 200);
    assert.match(shell.bytes.toString("utf8"), /data-build-id="unpacked-build"/);
    const asset = await request(instance, "/assets/v1/main.js", { host: "claude.ai" });
    assert.equal(asset.bytes.toString("utf8"), "export const unpacked = true;");
  } finally {
    await stop(instance);
  }
});

test("installed template turns on Cowork and uses the classic home unless the new home is chosen", async () => {
  // 录制模板里 yukon_silver（574905726）是 false，新版 Claude 只显示 Chat / Code（issue #4）。
  const runtimeDir = path.join(root, "cowork-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "bootstrap.json"), JSON.stringify({
    system_prompts: { other_prompt: { on: false } },
    org_growthbook: {
      hashing_algorithm: "djb2",
      features: {
        "574905726": { defaultValue: false },
        "577907085": { defaultValue: true },
        // claude_ai_hub_web_delivery：录制账号在新主页实验组里，新主页藏掉了「Chat | Cowork」切换。
        "2436273311": { defaultValue: true },
        // project_image：项目知识收不收图片。
        "3346981045": { defaultValue: false },
      },
    },
    gated_messages: { messages: { "secret:e9pmrg": "Use account memory" }, gates: [], locale: "en-US" },
    gated_imports_build_id: "fixture-build",
    gated_imports: {
      claude_ai_hub_web_delivery: { hash: "hub", css: [], preload: [] },
      cardinal: { hash: "cardinal", css: [], preload: [] },
    },
  }));
  const env = { CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache") };
  const features = async (extra) => {
    const instance = await start({ ...env, ...extra }, runtimeDir);
    try {
      const bootstrap = (await request(instance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
      const prompts = await request(instance, "/api/bootstrap/local/system_prompts", { host: "claude.ai" });
      assert.equal(prompts.status, 200);
      assert.deepEqual(prompts.json, bootstrap.system_prompts);
      return bootstrap;
    } finally {
      await stop(instance);
    }
  };
  const on = await features({});
  assert.deepEqual(on.system_prompts.other_prompt, { on: false });
  assert.ok(on.system_prompts.cowork_system_prompt.value.prompt.length > 0);
  assert.deepEqual(on.org_growthbook.features["574905726"], { defaultValue: true });
  assert.deepEqual(on.org_growthbook.features["577907085"], { defaultValue: true }, "其它功能保持模板原值");
  assert.equal(on.org_growthbook.hashing_algorithm, "djb2");
  // 默认经典主页：合并式主页的开关和按 gated_imports 下发的代码都要去掉，「对话 | Cowork」切换才会出现。
  assert.deepEqual(on.org_growthbook.features["2436273311"], { defaultValue: false });
  assert.deepEqual(Object.keys(on.gated_imports), ["cardinal"]);
  // 项目：知识里能传图片；删除、归档确认框有正文（没有时确认按钮是灰的），模板原有的文案不动。
  assert.deepEqual(on.org_growthbook.features["3346981045"], { defaultValue: true });
  assert.match(on.gated_messages.messages["secret:1lztl35"], /permanently deletes the project/);
  assert.match(on.gated_messages.messages["secret:nwsiqa"], /<link>archived projects<\/link>/);
  assert.equal(on.gated_messages.messages["secret:e9pmrg"], "Use account memory");
  const off = await features({ CLAUDE_LOCAL_COWORK: "0" });
  assert.deepEqual(off.system_prompts, { other_prompt: { on: false } });
  assert.deepEqual(off.org_growthbook.features["574905726"], { defaultValue: false });
  assert.deepEqual(off.org_growthbook.features["2436273311"], { defaultValue: false }, "主页样式和 Cowork 开关互不相干");
  // 设置里选了合并式主页：两处都按模板原样。
  const hub = await features({ CLAUDE_LOCAL_HUB_HOME: "1" });
  assert.deepEqual(hub.org_growthbook.features["574905726"], { defaultValue: true });
  assert.deepEqual(hub.org_growthbook.features["2436273311"], { defaultValue: true });
  assert.deepEqual(Object.keys(hub.gated_imports).sort(), ["cardinal", "claude_ai_hub_web_delivery"]);
});

// 经本地代理 CONNECT 一条隧道，返回已收到 200 的 socket。
async function tunnel(instance, target) {
  const socket = net.connect(instance.port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Bearer test-local-gateway-token\r\n\r\n`);
  const [first] = await once(socket, "data");
  assert.match(first.toString("latin1"), /^HTTP\/1\.1 200 /);
  return socket;
}

function readAll(socket) {
  return new Promise((resolve) => {
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("close", () => resolve(Buffer.concat(chunks)));
  });
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(message);
}

test("invalid CONNECT ports fail only that request and leave the managed proxy reachable", async () => {
  const instance = await start();
  try {
    for (const target of ["localhost:65536", "localhost:bad", "localhost:0"]) {
      const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: target });
      connect.end();
      const [response, socket] = await once(connect, "connect");
      socket.destroy();
      assert.equal(response.statusCode, 400);
    }
    const invalid = await request(instance, "/", { host: "claude.ai", extraHeaders: { host: "claude.ai:bad" } });
    assert.equal(invalid.status, 400);
    assert.equal((await request(instance, "/__codex_claude_local/health")).status, 200);
  } finally {
    await stop(instance);
  }
});

test("managed CONNECT inner gateway routes require the local gateway token", async () => {
  const instance = await start();
  try {
    for (const pathname of ["/v1/models", "/api/bootstrap", "/edge-api/bootstrap", "/api/account_profile", "/api/projects"]) {
      const unauthorized = await request(instance, pathname, { host: "claude.ai", auth: false });
      assert.equal(unauthorized.status, 403, pathname);
    }
    const authorized = await request(instance, "/v1/models", { host: "claude.ai" });
    assert.equal(authorized.status, 200);
  } finally {
    await stop(instance);
  }
});

test("pass-through tunnels close both sides and never leave upstream sockets behind", async () => {
  // Claude 的非 claude 域名都经这里直通；之前 Claude 一侧 RST 断开时上游连接一直留着，越积越多。
  const open = new Set();
  const upstream = net.createServer((socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => open.delete(socket));
    socket.on("data", (chunk) => {
      // 收到 "bye" 时先发一大段再正常关闭：Claude 一侧必须完整收到，不能被截断。
      if (chunk.toString().includes("bye")) socket.end(Buffer.alloc(4 * 1024 * 1024, 0x61));
      else socket.write(chunk);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const target = `127.0.0.1:${upstream.address().port}`;
  try {
    for (let i = 0; i < 20; i++) (await tunnel(service, target)).resetAndDestroy();
    await waitFor(() => open.size === 0, `Claude 一侧 RST 后上游仍开着 ${open.size} 条`);

    for (let i = 0; i < 20; i++) (await tunnel(service, target)).end();
    await waitFor(() => open.size === 0, `Claude 一侧正常关闭后上游仍开着 ${open.size} 条`);

    const echo = await tunnel(service, target);
    echo.write("ping");
    assert.equal((await once(echo, "data"))[0].toString(), "ping");
    const rest = readAll(echo);
    echo.write("bye");
    assert.equal((await rest).length, 4 * 1024 * 1024);
    await waitFor(() => open.size === 0, "上游正常关闭后连接没有回收");
  } finally {
    for (const socket of open) socket.destroy();
    upstream.close();
  }
});

test("pass-through tunnels use the configured upstream proxy and abort when Claude gives up", async () => {
  // Claude 被 --proxy-server 指到本代理后系统代理对它失效；直通也要经后端传入的出站代理。
  const connects = [];
  const held = new Set();
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.on("error", () => {});
    if (req.url.startsWith("slow.test")) {
      // 模拟连不上的目标：一直不回 CONNECT。
      // connect 事件交出的 socket 默认没人读，要 resume 才收得到对端关闭；
      // HTTP server 的 socket 允许半关，对端关闭只触发 end。
      held.add(socket);
      socket.once("end", () => held.delete(socket));
      socket.once("close", () => held.delete(socket));
      socket.resume();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({ CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}` });
  try {
    const socket = await tunnel(instance, "example.test:443");
    socket.write("hello");
    assert.equal((await once(socket, "data"))[0].toString(), "hello");
    socket.destroy();
    const ipv6 = await tunnel(instance, "[2001:db8::1]:8443");
    ipv6.destroy();
    assert.deepEqual(connects, ["example.test:443", "[2001:db8::1]:8443"]);

    // Claude 等不及先关掉：本代理要同时取消发往出站代理的那条，不在后台继续等。
    const pending = net.connect(instance.port, "127.0.0.1");
    pending.on("error", () => {});
    await once(pending, "connect");
    pending.write("CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n");
    await waitFor(() => held.size === 1, "没有发出 CONNECT");
    pending.destroy();
    await waitFor(() => held.size === 0, "Claude 放弃后发往出站代理的连接没有取消");
  } finally {
    await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
  }
});

test("clean managed runtime uses synthetic bootstrap and configured catalogs without private recordings", async () => {
  for (const pathname of ["/edge-api/bootstrap", "/api/bootstrap", "/api/bootstrap/local/app_start"]) {
    const result = await request(service, pathname, { host: "claude.ai" });
    assert.equal(result.status, 200);
    assert.equal(result.json.privateFixture, undefined);
    assert.equal(result.json.account.email_address, "local@claude.local");
    assert.equal(result.json.locale, "zh-Hans");
    assert.deepEqual(result.json.gated_imports, {});
    assert.deepEqual(result.json.current_user_access.features, [
      { feature: "cobalt_plinth", status: "available" },
      { feature: "cobalt_plinth_juniper", status: "available" },
      { feature: "cobalt_plinth_bramble", status: "available" },
      { feature: "cobalt_plinth_gorse", status: "available" },
      { feature: "cobalt_plinth_fescue", status: "available" },
      { feature: "cobalt_plinth_org_sharing", status: "available" },
      { feature: "cobalt_plinth_presence", status: "available" },
      { feature: "wiggle", status: "available" },
      { feature: "mcp_artifacts", status: "available" },
    ]);
    assert.equal(result.json.activeOrganization.settings.cobalt_plinth_bramble_enabled, true);
    assert.equal(result.json.activeOrganization.settings.cobalt_plinth_gorse_enabled, true);
    assert.equal(result.json.activeOrganization.uuid, result.json.resolved_org_uuid);
    assert.equal(result.json.activeOrganization.uuid, result.json.account.organization_uuid);
    assert.equal(result.json.account.memberships[0].organization.uuid, result.json.activeOrganization.uuid);
    assert.equal(result.json.account.memberships[0].status, "active");
    assert.equal(result.json.account.memberships[0].organization.capabilities.includes("chat"), true);
    assert.equal(result.json.account.workspace_memberships.length, 1);
    assert.equal(result.json.user.memberships[0].organization.uuid, result.json.activeOrganization.uuid);
    assert.ok(result.headers["set-cookie"].some((cookie) => cookie.startsWith(`lastActiveOrg=${result.json.activeOrganization.uuid};`)));
    assert.deepEqual(result.json.model_selector_config.find((entry) => entry.id === "chat").models.map((model) => model.id), modelIds);
    for (const surface of ["chat", "cowork", "code"]) {
      const { models } = result.json.model_selector_config.find((entry) => entry.id === surface);
      assert.ok(models.every(({ capabilities }) => capabilities.mm_images === (surface !== "code") && capabilities.mm_pdf === (surface !== "code")));
    }
  }
  const profile = await request(service, "/api/account_profile", { host: "claude.ai" });
  assert.equal(profile.json.privateFixture, undefined);
  assert.equal(profile.json.conversation_preferences, null);
  assert.equal(profile.json.display_name, "Local User");
  assert.equal(profile.json.full_name, "Local User");
  assert.equal(profile.json.organization_uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(profile.json.membership.organization.uuid, profile.json.organization_uuid);
  assert.ok(profile.headers["set-cookie"].some((cookie) => cookie.startsWith(`lastActiveOrg=${profile.json.organization_uuid};`)));
  const catalog = await request(service, "/i18n/s/zh-Hans.json", { host: "claude.ai" });
  assert.deepEqual(catalog.json, { message: "translated" });
  const chromeLocaleCatalog = await request(service, "/i18n/s/zh-CN.json", { host: "claude.ai" });
  assert.deepEqual(chromeLocaleCatalog.json, { message: "translated" });
  const defaultLocaleCatalog = await request(service, "/i18n/s/en-US.json", { host: "claude.ai" });
  assert.deepEqual(defaultLocaleCatalog.json, { message: "translated" });
});

test("disabling localization serves English identity data from a recorded zh-Hans template", async () => {
  const recordedDir = path.join(root, "recorded-english");
  fs.mkdirSync(path.join(recordedDir, ".cache"), { recursive: true });
  fs.cpSync(path.join(here, "mock-templates", "0f183c1216"), path.join(recordedDir, "mock"), { recursive: true });
  const instance = await start({ CLAUDE_LOCAL_RECORDED_DIR: recordedDir, CLAUDE_LOCAL_LOCALIZATION: "0" });
  try {
    for (const pathname of ["/api/bootstrap", "/edge-api/bootstrap", "/api/bootstrap/local/app_start"]) {
      const bootstrap = await request(instance, pathname, { host: "claude.ai" });
      assert.equal(bootstrap.status, 200, pathname);
      assert.equal(bootstrap.json.locale, "en-US", pathname);
    }
    const profile = await request(instance, "/api/account_profile", { host: "claude.ai" });
    assert.equal(profile.status, 200);
    assert.equal(profile.json.locale, "en-US");
  } finally {
    await stop(instance);
  }
});

test("organization detail never resets the active-org cookie (Desktop re-checks the allowlist on every change)", async () => {
  // Desktop 主进程监听 lastActiveOrg cookie，一变就请求 /api/organizations/<id> 查插件白名单；
  // 这个接口再下发 cookie 就是死循环（实测 1600+ 次/秒，主进程卡死、窗口点不动）。
  const detail = await request(service, "/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab", { host: "claude.ai" });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(detail.headers["set-cookie"], undefined);
  // 活动组织仍由 bootstrap 入口设置。
  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.ok(String(bootstrap.headers["set-cookie"]).includes("lastActiveOrg="));
});

test("managed organization discovery stays on the already joined local organization", async () => {
  const discoverable = await request(service, "/api/organizations/discoverable", { host: "claude.ai" });
  assert.equal(discoverable.status, 200);
  assert.deepEqual(discoverable.json.organizations, []);
  assert.deepEqual(discoverable.json.data, []);
  assert.deepEqual(discoverable.json.items, []);
  assert.ok(discoverable.headers["set-cookie"].some((cookie) => cookie.startsWith("lastActiveOrg=e0e877d3-8475-44a1-a501-4fc431b085ab;")));

  const joined = await request(service, "/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab/join", {
    host: "claude.ai", method: "POST", body: {},
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.joined, true);
  assert.equal(joined.json.is_member, true);
  assert.equal(joined.json.membership.organization.uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(joined.json.membership.status, "active");
});

test("managed feature flags are independently reflected without granting system permissions", async () => {
  const result = await request(service, "/api/desktop/features", { host: "claude.ai" });
  assert.deepEqual(result.json.features["1291166712"].value, { enabled: false, appScopedEnabled: false });
  assert.equal(result.json.chicagoEnabled, undefined);
  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.feature_flags.computer_use, false);
  assert.equal(bootstrap.json.account.capabilities.includes("computer_use"), false);
});

test("managed usage returns the frontend limits contract without invented subscription usage", async () => {
  const usage = await request(service, "/api/organizations/local/usage?skip_spend=1", { host: "claude.ai" });
  assert.equal(usage.status, 200);
  assert.deepEqual(usage.json.limits, []);
  assert.equal(usage.json.five_hour, null);
  assert.equal(usage.json.extra_usage.used_credits, null);
  assert.equal(usage.json.windows, undefined);
  const bootstrap = await request(service, "/edge-api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.served_copy["web.plan_name.max_20x"], "Codex++ 本地网关");
});

test("managed model selector responses include per-model runtime windows", async () => {
  for (const host of ["claude.ai", "api.anthropic.com"]) {
    for (const surface of ["cc", "ccd", "ccr"]) {
      for (const prefix of ["/api", "/api/organizations/local"]) {
        const result = await request(service, `${prefix}/model_selector/${surface}`, { host });
        assert.equal(result.status, 200);
        const [config] = result.json.model_selector_config;
        assert.equal(config.id, surface);
        assert.deepEqual(config.models.map((entry) => [entry.id, entry.context_window]), Object.entries(modelWindows));
        assert.deepEqual(config.models.map((entry) => [entry.id, entry.runtime.max_input_tokens]), Object.entries(modelWindows));
      }
    }
  }
});

test("model window metadata validates configured values", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "alpha/claude-opus-4-6",
    CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify({ "alpha/claude-opus-4-6": 1_000_000 }),
  });
  assert.equal(modelWindow(config, "alpha/claude-opus-4-6"), 1_000_000);
  assert.equal(modelWindow(config, "unknown"), 200_000);
  assert.equal(modelWindow(config, "ALPHA/claude-opus-4-6"), 1_000_000);
  assert.equal(modelWindow(config, "claude-opus-4-6"), 1_000_000, "裸模型名也能命中带前缀的声明");
  for (const value of ["[]", '{"m":0}', '{"m":-1}', '{"m":"1100000"}', '{"m":1.1}']) {
    assert.throws(() => runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: value }), /model windows/);
  }
});

test("selected model falls back to the gateway default window instead of 200k", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "jojocodemax/gpt-6.1-sol",
    CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(["jojocodemax/gpt-6.1-sol", "chatgpt/gpt-6.1-terra"]),
    CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify({}),
    CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW: "1100000",
  });
  assert.equal(config.defaultWindow, 1_100_000);
  assert.equal(modelWindow(config, "jojocodemax/gpt-6.1-sol"), 1_100_000, "选中的模型用网关窗口");
  assert.equal(modelWindow(config, "chatgpt/gpt-6.1-terra"), 200_000, "没声明的其它模型仍按 200k 兜底");
  // 写坏了就当没给：不因为一个环境变量让启动失败
  for (const value of ["", "abc", "0", "-1", "1.5"]) {
    const broken = runtimeConfig({
      CLAUDE_LOCAL_MANAGED: "1",
      CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
      CLAUDE_LOCAL_GATEWAY_MODEL: "jojocodemax/gpt-6.1-sol",
      CLAUDE_LOCAL_GATEWAY_KEY: "test",
      CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW: value,
    });
    assert.equal(broken.defaultWindow, 200_000);
  }
});

test("gateway forwarding preserves the configured root, authentication and selected provider/model", async () => {
  for (const host of [undefined, "api.anthropic.com"]) {
    const result = await request(service, "/v1/messages?choice=1", {
      host,
      extraHeaders: { "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14" },
      body: { model: modelIds[2], messages: [{ role: "user", content: "test prompt" }], diagnostics: {}, metadata: { diagnostics: {}, user_id: "preserved" } },
    });
    assert.equal(result.status, 200);
    const call = received.at(-1);
    assert.equal(call.path, "/gw/desktop/v1/messages?choice=1");
    assert.equal(call.headers.authorization, "Bearer test-local-gateway-token");
    assert.equal(call.headers["x-api-key"], "test-local-gateway-token");
    assert.equal(call.headers["anthropic-beta"], "claude-code-20250219,interleaved-thinking-2025-05-14");
    assert.equal(call.body.model, modelIds[2]);
    assert.equal(call.body.diagnostics, undefined);
    assert.deepEqual(call.body.metadata, { user_id: "preserved" });
  }
  const result = await request(service, "/v1/models");
  assert.deepEqual(result.json.data.map((entry) => entry.id), modelIds);
});

test("billing header blocks are stripped before forwarding so differing cch yields byte-identical upstream bodies (#72)", async () => {
  const staticBlock = { type: "text", text: "You are a helpful coding assistant.", cache_control: { type: "ephemeral" } };
  const userText = "x-anthropic-billing-header: cc_version=2.1.355; cch=keep-user-message;";
  for (const [host, headerName] of [[undefined, "x-anthropic-billing-header"], ["api.anthropic.com", "x-anthropic-billing-hdr"]]) {
    const first = await request(service, "/v1/messages", {
      host,
      body: {
        model: modelIds[0],
        system: [
          { type: "text", text: `${headerName}: cc_version=2.1.355.abc; cc_entrypoint=cli; cch=11111;` },
          staticBlock,
        ],
        messages: [{ role: "user", content: userText }],
      },
    });
    const second = await request(service, "/v1/messages", {
      host,
      body: {
        model: modelIds[0],
        system: [
          { type: "text", text: `${headerName}: cc_version=2.1.355.abc; cc_entrypoint=cli; cch=22222;` },
          staticBlock,
        ],
        messages: [{ role: "user", content: userText }],
      },
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const [call1, call2] = received.slice(-2);
    assert.equal(call1.raw, call2.raw, `upstream bodies must be byte-identical (${headerName})`);
    assert.deepEqual(call1.body.system, [staticBlock]);
    assert.equal(call1.body.messages[0].content, userText);
  }

  // 上游使用官方 Anthropic OAuth 令牌时保留计费归因块。
  const oauthInst = await start({ CLAUDE_LOCAL_GATEWAY_KEY: "sk-ant-oat01-real-oauth" });
  try {
    const billingBlock = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355.abc; cch=99999;" };
    const oauthRes = await request(oauthInst, "/v1/messages", {
      extraHeaders: { authorization: "Bearer sk-ant-oat01-real-oauth" },
      body: { model: modelIds[0], system: [billingBlock, staticBlock], messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(oauthRes.status, 200);
    assert.deepEqual(received.at(-1).body.system, [billingBlock, staticBlock]);
  } finally {
    await stop(oauthInst);
  }
});

test("Desktop OAuth on the main site preserves redirect state and scope across hosts (#64)", async () => {
  // Desktop 19 从主窗口所在域发起授权，可能在另一域换票。
  for (const [host, tokenHost] of [["claude.ai", "api.anthropic.com"], ["claude.com", "claude.com"]]) {
    const endpoint = "/v1/oauth/local/authorize";
    const probe = await request(service, endpoint, { host });
    assert.equal(probe.json.session_stale_for_elevated_grant, false);
    const state = "a+b & c";
    const scope = "user:profile user:inference";
    const auth = await request(service, endpoint, {
      host, body: { redirect_uri: "claude://oauth/callback?client=desktop", state, scope },
    });
    const redirect = new URL(auth.json.redirect_uri);
    assert.equal(redirect.searchParams.get("client"), "desktop");
    assert.ok(auth.json.code);
    assert.equal(redirect.searchParams.get("code"), auth.json.code);
    assert.equal(redirect.searchParams.get("state"), state);
    assert.equal(auth.json.state, state);
    const token = await request(service, "/v1/oauth/token", {
      host: tokenHost, body: { grant_type: "authorization_code", code: auth.json.code },
    });
    assert.equal(token.json.scope, scope);
    assert.ok(token.json.access_token && token.json.refresh_token);
    const revoke = await request(service, "/v1/oauth/token/revoke", { host, body: { token: token.json.access_token } });
    assert.deepEqual(revoke.json, {});
  }
  const refresh = await request(service, "/v1/oauth/token", {
    host: "claude.ai", body: { grant_type: "refresh_token" },
  });
  assert.ok(refresh.json.scope.includes("user:sessions:claude_code"));
  assert.ok(refresh.json.created_at > 0);
});

test("Code OAuth beta header is stripped for API keys and local sessionKey encodes the local account UUID (#45)", async () => {
  assert.equal(gatewayBetaHeader("oauth-2025-04-20", "sk-ant-api03-test"), undefined);
  assert.equal(
    gatewayBetaHeader("claude-code-20250219, oauth-2025-04-20, effort-2025-11-24", "sk-relay-key"),
    "claude-code-20250219,effort-2025-11-24",
  );
  assert.equal(
    gatewayBetaHeader("claude-code-20250219,oauth-2025-04-20", "sk-ant-oat01-real-oauth"),
    "claude-code-20250219,oauth-2025-04-20",
  );

  // 验证 Desktop 6.x 的 Qk(sessionKey) 算法能从 sk-ant-sid02- 前缀准确还原 ACCOUNT.uuid
  const accountUuid = "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54";
  const sid = localSessionKey(accountUuid);
  assert.ok(sid.startsWith("sk-ant-sid02-"));
  const decodedHex = Buffer.from(sid.slice(13, 35), "base64url").toString("hex");
  const decodedUuid = `${decodedHex.slice(0, 8)}-${decodedHex.slice(8, 12)}-${decodedHex.slice(12, 16)}-${decodedHex.slice(16, 20)}-${decodedHex.slice(20)}`;
  assert.equal(decodedUuid, accountUuid);

  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  const cookies = bootstrap.headers["set-cookie"] ?? [];
  const sessionCookie = cookies.find((cookie) => cookie.startsWith("sessionKey="));
  const orgCookie = cookies.find((cookie) => cookie.startsWith("lastActiveOrg="));
  assert.ok(sessionCookie?.includes(`sessionKey=${sid};`), `expected encoded sessionKey, got ${sessionCookie}`);
  assert.ok(sessionCookie?.includes("Max-Age=34560000") && sessionCookie?.includes("HttpOnly") && sessionCookie?.includes("Secure"));
  assert.ok(orgCookie?.includes("Max-Age=34560000"));

  // api.anthropic.com OAuth 换票链与 CLI bootstrap 均在本地完成，不泄露假令牌到真官方
  const scope = "user:inference user:profile user:sessions:claude_code";
  const auth = await request(service, "/v1/oauth/e0e877d3-8475-44a1-a501-4fc431b085ab/authorize", {
    host: "api.anthropic.com",
    method: "POST",
    body: { redirect_uri: "https://console.anthropic.com/oauth/code/callback", scope, state: "st1" },
  });
  assert.equal(auth.status, 200);
  assert.ok(auth.json.code);

  const exchanged = await request(service, "/v1/oauth/token", {
    host: "api.anthropic.com",
    method: "POST",
    body: { grant_type: "authorization_code", code: auth.json.code },
  });
  assert.equal(exchanged.status, 200);
  assert.equal(exchanged.json.scope, scope);
  assert.ok(exchanged.json.access_token.startsWith("local-access-"));

  const oauthProfile = await request(service, "/api/oauth/profile", { host: "api.anthropic.com" });
  assert.equal(oauthProfile.status, 200);
  assert.equal(oauthProfile.json.account.uuid, accountUuid);
  assert.equal(oauthProfile.json.organization.organization_type, "claude_max");
  assert.equal(oauthProfile.json.organization.rate_limit_tier, "default_claude_max_20x");

  const oauthAccount = await request(service, "/api/oauth/account", { host: "api.anthropic.com" });
  assert.equal(oauthAccount.status, 200);
  assert.equal(oauthAccount.json.account.uuid, accountUuid);

  const revoke = await request(service, "/v1/oauth/token/revoke", {
    host: "api.anthropic.com",
    method: "POST",
    body: { token: exchanged.json.access_token },
  });
  assert.equal(revoke.status, 200);

  const cliBootstrap = await request(service, "/api/claude_cli/bootstrap", { host: "api.anthropic.com" });
  assert.equal(cliBootstrap.status, 200);
  assert.equal(cliBootstrap.json.enabled, true);
});

test("remote HTTPS gateway requests route through the configured upstream proxy", async () => {
  const gatewayCalls = [];
  const tlsGateway = https.createServer({
    key: fs.readFileSync(path.join(caDir, "server.key")),
    cert: fs.readFileSync(path.join(caDir, "server.crt")),
  }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      gatewayCalls.push({ path: req.url, auth: req.headers.authorization, model: parsed.model, stream: Boolean(parsed.stream) });
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "via-proxy" } })}\n\n`
          + `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_proxy", content: [{ type: "text", text: "ok-via-proxy" }] }));
    });
  });
  tlsGateway.listen(0, "127.0.0.1");
  await once(tlsGateway, "listening");

  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket, head) => {
    connects.push(req.url);
    socket.on("error", () => {});
    const target = net.connect(tlsGateway.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");

  const instance = await start({
    CLAUDE_LOCAL_GATEWAY_URL: "https://gateway.anthropic.com",
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
    NODE_EXTRA_CA_CERTS: path.join(caDir, "ca.pem"),
  });
  try {
    // 1. CLI / Desktop forwardGateway (/v1/messages)
    const forwarded = await request(instance, "/v1/messages", {
      body: { model: modelIds[0], messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.json.content[0].text, "ok-via-proxy");

    // 2. RPC ConversationService (anthropicStream)
    const rpc = await request(instance, "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/SendAndSettle", {
      host: "claude.ai",
      body: send("b0b0b0b0-b1b1-42c2-83d3-e4e4e4e4e4e4", "hello rpc", modelIds[0]),
      type: "application/proto",
    });
    assert.equal(rpc.status, 200);

    assert.ok(connects.length >= 1, "远程 HTTPS 网关必须经出站代理 CONNECT 隧道");
    assert.ok(connects.every((target) => target === "gateway.anthropic.com:443"), `unexpected CONNECT targets: ${connects.join(", ")}`);
    assert.equal(gatewayCalls.length, 2);
    assert.equal(gatewayCalls[0].auth, "Bearer test-local-gateway-token");
    assert.equal(gatewayCalls[1].stream, true);
  } finally {
    await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
    tlsGateway.closeAllConnections();
    tlsGateway.close();
  }
});

test("plain-http remote gateways are asked through the upstream proxy with the full address", async () => {
  const seen = [];
  const upstreamProxy = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_plain", content: [{ type: "text", text: "ok-via-forward-proxy" }] }));
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_GATEWAY_URL: "http://gateway.example.com",
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  try {
    const forwarded = await request(instance, "/v1/messages", {
      body: { model: modelIds[0], messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.json.content[0].text, "ok-via-forward-proxy");
    assert.deepEqual(seen, [{
      url: "http://gateway.example.com/v1/messages", host: "gateway.example.com", auth: "Bearer test-local-gateway-token",
    }]);
  } finally {
    await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
  }
});

test("gateways on this machine or the local network are never sent to the upstream proxy", () => {
  // 出站代理是按「怎么连 claude.ai」选的，系统代理的例外名单没带过来：这些地址一律直连。
  for (const host of [
    "localhost", "127.0.0.1", "[::1]", "::1", "10.0.0.8", "172.16.3.4", "172.31.255.1", "192.168.1.20", "169.254.10.1",
    "nas", "gateway.local", "[fd12:3456::1]", "[fe80::1]",
  ]) assert.equal(isLocalNetworkHost(host), true, host);
  for (const host of [
    "api.example.com", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.1.1", "11.0.0.1", "[2001:db8::1]", "local.example.com",
  ]) assert.equal(isLocalNetworkHost(host), false, host);
});

test("managed loopback routes reject cross-site and unauthenticated requests before attaching gateway credentials", async () => {
  const before = received.length;
  for (const options of [
    { auth: false },
    { extraHeaders: { authorization: "Bearer invalid" } },
    { extraHeaders: { origin: "https://untrusted.example" } },
    { extraHeaders: { origin: "null" } },
  ]) {
    const response = await request(service, "/v1/messages", { ...options, body: { model: modelIds[1], messages: [] } });
    assert.equal(response.status, 403);
  }
  assert.equal(received.length, before);
  const health = await request(service, "/__codex_claude_local/health", { extraHeaders: { origin: "null" } });
  assert.equal(health.status, 403);
});

test("RPC sends preserve model choice, switching, complete history and restart state", async () => {
  const conv = "a0a0a0a0-b1b1-42c2-83d3-e4e4e4e4e4e4";
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host: "claude.ai", body, type: "application/proto",
  });
  await rpc("SendAndSettle", send(conv, "first test", modelIds[1]));
  assert.equal(received.at(-1).body.model, modelIds[1]);
  const switchModel = Buffer.concat([header(conv), ld(27, ld(1, ld(2, modelIds[2])))]);
  await rpc("PerformAction", switchModel);
  await rpc("SendAndSettle", send(conv, "second test"));
  assert.equal(received.at(-1).body.model, modelIds[2]);
  assert.deepEqual(received.at(-1).body.messages, [
    { role: "user", content: "first test" },
    { role: "assistant", content: "gateway reply" },
    { role: "user", content: "second test" },
  ]);
  await request(service, "/api/organizations/local/notification/preferences", {
    host: "claude.ai", method: "PATCH",
    body: { preferences: { feature_preference: { complete: { enable_email: false } } } },
  });
  await stop(service);
  const saved = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  assert.equal(saved.conversations[0].turns[0].model, modelIds[1]);
  assert.equal(saved.conversations[0].model, modelIds[2]);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(root, "state.json")).mode & 0o777, 0o600);
  service = await start();
  await rpc("SendAndSettle", send(conv, "third test"));
  assert.equal(received.at(-1).body.model, modelIds[2]);
  assert.equal(received.at(-1).body.messages.length, 5);
  const prefs = await request(service, "/api/organizations/local/notification/preferences", { host: "claude.ai" });
  assert.equal(prefs.json.preferences.feature_preference.complete.enable_email, false);
  assert.equal(service.output().includes("first test"), false);
  assert.equal(service.output().includes("test-local-gateway-token"), false);
});

function parseGateway(chunks) {
  const result = { text: "", stop: 0, error: null };
  const parser = createGatewayStreamParser({
    text: (text) => { result.text += text; },
    stop: () => { result.stop++; },
    error: (message) => { result.error = message; },
  });
  for (const chunk of chunks) parser.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  parser.end();
  return result;
}

test("gateway stream parser tolerates CRLF, split characters, [DONE] and missing message_stop", () => {
  const body = Buffer.from('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\r\n\r\ndata: [DONE]\r\n\r\n');
  const cut = body.indexOf("你") + 1;
  const crlf = body.indexOf("\r\n\r\n") + 1;
  assert.deepEqual(parseGateway([body.subarray(0, cut), body.subarray(cut, crlf), body.subarray(crlf)]), { text: "你好", stop: 1, error: null });
  assert.deepEqual(parseGateway(['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"a"}}\n\n', 'data: {"type":"message_stop"}\n\n']), { text: "a", stop: 1, error: null });
  // 一个事件多行 data
  assert.deepEqual(parseGateway(['data: {"type":"content_block_delta",\ndata: "delta":{"type":"text_delta","text":"b"}}\n\n']), { text: "b", stop: 1, error: null });
});

test("gateway stream parser reports upstream errors instead of ending silently", () => {
  assert.deepEqual(parseGateway(['event: error\ndata: {"type":"error","error":{"message":"Overloaded"}}\n\n']), { text: "", stop: 0, error: "上游返回错误：Overloaded" });
  assert.deepEqual(parseGateway([]), { text: "", stop: 0, error: "上游没有返回任何内容" });
  assert.deepEqual(parseGateway(['event: ping\ndata: {"type":"ping"}\n\n']), { text: "", stop: 0, error: "上游没有返回任何内容" });
  // 无视 stream:true、直接回整段 JSON 的网关
  assert.deepEqual(parseGateway(['{"type":"message","content":[{"type":"text","text":"whole"}]}']), { text: "whole", stop: 1, error: null });
  assert.deepEqual(parseGateway(['{"error":{"message":"model not found"}}']), { text: "", stop: 0, error: "上游返回错误：model not found" });
  assert.equal(parseGateway(["<html>bad gateway</html>"]).error, "上游返回的不是流式回复：<html>bad gateway</html>");
  assert.equal(gatewayHttpError(401, Buffer.from('{"type":"error","error":{"message":"invalid x-api-key"}}')), "上游返回 HTTP 401：invalid x-api-key");
  assert.equal(gatewayHttpError(502, Buffer.from("  <h1>Bad\n Gateway</h1> ")), "上游返回 HTTP 502：<h1>Bad Gateway</h1>");
  assert.equal(gatewayHttpError(500, Buffer.alloc(0)), "上游返回 HTTP 500");
});

function sseEvents(bytes) {
  return bytes.toString("utf8").split("\n\n").filter(Boolean).map((block) => {
    const event = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
}

test("credential files are private by POSIX mode and owner, and by file type alone on Windows", () => {
  const file = (mode, uid = 501, { link = false, regular = true } = {}) => ({
    mode, uid, isFile: () => regular, isSymbolicLink: () => link,
  });
  assert.equal(isPrivateFile(file(0o100600), { platform: "darwin", uid: 501 }), true);
  assert.equal(isPrivateFile(file(0o100644), { platform: "darwin", uid: 501 }), false);
  assert.equal(isPrivateFile(file(0o100600, 0), { platform: "darwin", uid: 501 }), false);
  // Windows：lstat 的 mode 恒为 0o666、uid 为 0，以前按 POSIX 校验必然失败，听写 503。
  assert.equal(isPrivateFile(file(0o100666, 0), { platform: "win32", uid: undefined }), true);
  assert.equal(isPrivateFile(file(0o100666, 0, { link: true }), { platform: "win32", uid: undefined }), false);
  assert.equal(isPrivateFile(file(0o40666, 0, { regular: false }), { platform: "win32", uid: undefined }), false);
});

test("Cowork BFF lists keep the shapes Claude validates", async () => {
  const servers = await request(service, "/api/directory/servers?limit=5000&visibility=public", { host: "claude.ai" });
  assert.deepEqual(servers.json, { servers: [], next_cursor: null });
  const tasks = await request(service, "/api/organizations/local/activation/cowork/tasks", { host: "claude.ai" });
  assert.deepEqual(tasks.json, { tasks: [] });
});

test("REST completions show the upstream's error in the reply and end the stream properly", async () => {
  const completion = async (conv, prompt) => {
    const result = await request(service, `/api/organizations/local/chat_conversations/${conv}/completion`, {
      host: "claude.ai",
      body: { prompt, turn_message_uuids: { human_message_uuid: crypto.randomUUID(), assistant_message_uuid: crypto.randomUUID() } },
    });
    assert.equal(result.status, 200);
    const events = sseEvents(result.bytes);
    assert.equal(events.at(-1).event, "message_stop", "流必须正常收尾，否则 Claude 显示「连接已中断」");
    return events.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta.text).join("");
  };
  assert.equal(await completion(crypto.randomUUID(), "case:http-401"), "[网关错误：上游返回 HTTP 401：invalid x-api-key]");
  assert.equal(await completion(crypto.randomUUID(), "case:stream-error"), "[网关错误：上游返回错误：Overloaded]");
  assert.equal(await completion(crypto.randomUUID(), "case:json"), "whole json reply");
  const conv = crypto.randomUUID();
  assert.equal(await completion(conv, "case:crlf"), "换行 ok");
  assert.equal(received.at(-1).body.max_tokens, 4096);
  // 会话详情带上消息和叶子节点（#16）
  const detail = await request(service, `/api/organizations/local/chat_conversations/${conv}`, { host: "claude.ai" });
  assert.deepEqual(detail.json.chat_messages.map((m) => [m.sender, m.text]), [["human", "case:crlf"], ["assistant", "换行 ok"]]);
  assert.equal(detail.json.current_leaf_message_uuid, detail.json.chat_messages[1].uuid);
  assert.equal(service.output().includes("invalid x-api-key"), false, "受管模式不把上游错误细节写进日志");
});

test("Responses upstream serves Code, REST Chat and title requests through the managed proxy", async () => {
  const seen = [];
  const responses = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push({ path: req.url, body, auth: req.headers.authorization, anthropicKey: req.headers["x-api-key"] });
    const output = { id: "resp_fixture", status: "completed", model: "gpt-fixture", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Responses fixture OK" }] }], usage: { input_tokens: 3, output_tokens: 4 } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(output));
  });
  responses.listen(0, "127.0.0.1");
  await once(responses, "listening");
  let instance;
  try {
    instance = await start({
      CLAUDE_LOCAL_GATEWAY_URL: `http://127.0.0.1:${responses.address().port}/v1`,
      CLAUDE_LOCAL_GATEWAY_API_FORMAT: "openai_responses",
      CLAUDE_LOCAL_GATEWAY_MODEL: "gpt-fixture",
      CLAUDE_LOCAL_GATEWAY_MODELS: '["gpt-fixture"]',
    });
    const code = await request(instance, "/v1/messages", { body: { model: "claude-opus-4-8", max_tokens: 64, messages: [{ role: "user", content: "code fixture" }] } });
    assert.equal(code.status, 200);
    assert.equal(code.json.content[0].text, "Responses fixture OK");
    const chat = await request(instance, `/api/organizations/local/chat_conversations/${crypto.randomUUID()}/completion`, { host: "claude.ai", body: { prompt: "chat fixture" } });
    assert.equal(chat.status, 200);
    assert.match(chat.bytes.toString(), /Responses fixture OK/);
    assert.equal(sseEvents(chat.bytes).at(-1).event, "message_stop");
    const title = await request(instance, `/api/organizations/local/chat_conversations/${crypto.randomUUID()}/title`, { host: "claude.ai", body: { message_content: "title fixture" } });
    assert.equal(title.json.title, "Responses fixture OK");
    assert.ok(seen.length >= 3);
    for (const call of seen) {
      assert.equal(call.path, "/v1/responses");
      assert.equal(call.body.model, "gpt-fixture");
      assert.equal(call.body.store, false);
      assert.equal(call.auth, "Bearer test-local-gateway-token");
      assert.equal(call.anthropicKey, undefined);
    }
  } finally {
    await stop(instance);
    responses.closeAllConnections();
    await new Promise((resolve) => responses.close(resolve));
  }
});

test("REST chats reopen with the last selected model and use it for the next reply", async () => {
  const base = `/api/organizations/local/chat_conversations/${crypto.randomUUID()}`;
  const host = "claude.ai";
  await request(service, `${base}/completion`, { host, body: { prompt: "first turn" } });
  assert.equal(received.at(-1).body.model, modelIds[0]);
  await request(service, `${base}/completion`, { host, body: { prompt: "switch model", model: modelIds[2] } });
  assert.equal(received.at(-1).body.model, modelIds[2]);

  await stop(service);
  service = await start();
  const detail = (await request(service, base, { host })).json;
  assert.equal(detail.model, modelIds[2]);
  assert.equal(detail.chat_messages.length, 4);
  await request(service, `${base}/completion`, { host, body: { prompt: "continue" } });
  assert.equal(received.at(-1).body.model, modelIds[2]);
});

test("REST completions accept compressed request bodies and conversations can be renamed and deleted", async () => {
  const conv = crypto.randomUUID();
  const base = `/api/organizations/local/chat_conversations/${conv}`;
  for (const [encoding, encode] of [["gzip", zlib.gzipSync], ["br", zlib.brotliCompressSync], ["deflate", zlib.deflateSync]]) {
    const body = Buffer.from(JSON.stringify({
      prompt: "压缩过的提问",
      turn_message_uuids: { human_message_uuid: crypto.randomUUID(), assistant_message_uuid: crypto.randomUUID() },
    }));
    await request(service, `${base}/completion`, { host: "claude.ai", body: encode(body), extraHeaders: { "content-encoding": encoding } });
    assert.equal(received.at(-1).body.messages.at(-1).content, "压缩过的提问", `${encoding} 请求体要先解压`);
  }
  // 首条用户消息兜底命名
  assert.equal((await request(service, base, { host: "claude.ai" })).json.name, "压缩过的提问");
  const renamed = await request(service, base, { host: "claude.ai", method: "PATCH", body: { name: "  新名字  " } });
  assert.equal(renamed.json.name, "新名字");
  const deleted = await request(service, base, { host: "claude.ai", method: "DELETE" });
  assert.equal(deleted.status, 204);
  const list = await request(service, "/api/organizations/local/chat_conversations", { host: "claude.ai" });
  assert.equal(list.json.some((c) => c.uuid === conv), false);
});

test("RPC replies carry the upstream's HTTP error and RPC conversations open with their messages", async () => {
  const conv = "c0c0c0c0-d1d1-42e2-83f3-a4a4a4a4a4a4";
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host: "claude.ai", body, type: "application/proto",
  });
  await rpc("SendAndSettle", send(conv, "case:http-401"));
  const detail = await request(service, `/api/organizations/local/chat_conversations/${conv}`, { host: "claude.ai" });
  const messages = detail.json.chat_messages;
  assert.deepEqual(messages.map((m) => m.sender), ["human", "assistant"]);
  for (const message of messages) {
    for (const field of ["files", "files_v2", "attachments", "sync_sources"]) assert.deepEqual(message[field], [], field);
  }
  assert.equal(messages[0].text, "case:http-401");
  assert.match(messages[1].text, /\[网关错误：上游返回 HTTP 401：invalid x-api-key\]$/);
  assert.equal(messages[1].parent_message_uuid, messages[0].uuid);
  assert.equal(detail.json.current_leaf_message_uuid, messages[1].uuid);
  const list = await request(service, "/api/organizations/local/chat_conversations", { host: "claude.ai" });
  assert.equal(list.json.find((c) => c.uuid === conv).chat_messages, undefined, "会话列表不带消息");
});

test("projects keep their instructions and knowledge, hand them to the model in their chats, and survive a restart", async () => {
  const host = "claude.ai";
  const org = "/api/organizations/local";
  const created = await request(service, `${org}/projects`, {
    host, body: { name: "  小说  ", description: "写一本小说", is_private: true, is_starred: true },
  });
  assert.equal(created.status, 201);
  const project = created.json;
  assert.equal(project.name, "小说");
  assert.equal(project.prompt_template, "");
  assert.equal(project.archived_at, null);
  assert.equal(typeof project.creator.uuid, "string");
  assert.ok(project.permissions.includes("chat_project:chat:create"));
  const base = `${org}/projects/${project.uuid}`;

  // 两种列表都看得到；v1 是数组，v2 是分页。
  assert.deepEqual((await request(service, `${org}/projects?include_harmony_projects=true&limit=30`, { host })).json.map((p) => p.uuid), [project.uuid]);
  const page = (await request(service, `${org}/projects_v2?limit=30&offset=0&filter=is_creator&order_by=latest_activity&is_archived=false`, { host })).json;
  assert.deepEqual(page.data.map((p) => p.uuid), [project.uuid]);
  assert.equal(page.pagination.has_more, false);
  assert.equal((await request(service, `${org}/projects/count`, { host })).json.count, 1);

  const updated = await request(service, base, { host, method: "PUT", body: { prompt_template: "Always answer in haiku." } });
  assert.equal(updated.json.prompt_template, "Always answer in haiku.");
  const doc = await request(service, `${base}/docs`, { host, body: { file_name: "world.md", content: "The capital is Zed." } });
  assert.equal(doc.status, 201);
  assert.equal(doc.json.content, "The capital is Zed.");
  assert.equal((await request(service, `${base}/docs?compact=true`, { host })).json[0].content, undefined);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const boundary = `----test${crypto.randomUUID()}`;
  const uploaded = await request(service, `${base}/upload`, {
    host, type: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="map.png"\r\nContent-Type: image/png\r\n\r\n`),
      png, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  assert.equal(uploaded.json.file_kind, "image");
  assert.equal(uploaded.json.preview_asset.image_width, 1);
  const preview = await request(service, uploaded.json.preview_url, { host });
  assert.deepEqual(preview.bytes, png);

  // REST 建的会话带着项目，回复时项目的指令、文档和图片都发给模型。
  const conv = (await request(service, `${org}/chat_conversations`, { host, body: { project_uuid: project.uuid } })).json;
  assert.equal(conv.project_uuid, project.uuid);
  await request(service, `${org}/chat_conversations/${conv.uuid}/completion`, { host, body: { prompt: "首都在哪？" } });
  const sent = received.at(-1).body;
  assert.match(sent.system[0].text, /Always answer in haiku\./);
  assert.match(sent.system[0].text, /<source>world\.md<\/source>[\s\S]*The capital is Zed\./);
  assert.deepEqual(sent.system[0].cache_control, { type: "ephemeral" });
  assert.equal(sent.messages[0].content[0].type, "image");
  assert.equal(sent.messages[0].content[0].source.data, png.toString("base64"));
  assert.deepEqual(sent.messages[0].content.at(-1), { type: "text", text: "首都在哪？" });
  assert.deepEqual((await request(service, `${base}/conversations_v2?limit=30&offset=0`, { host })).json.data.map((c) => c.uuid), [conv.uuid]);

  // RPC：第一条消息带着项目 id（SendMessage 第 9 号字段）。
  const rpcConv = crypto.randomUUID();
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host, body, type: "application/proto",
  });
  await rpc("SendAndSettle", Buffer.concat([
    header(rpcConv),
    ld(2, Buffer.concat([ld(1, `user-${crypto.randomUUID()}`), ld(2, `assistant-${crypto.randomUUID()}`), ld(3, "RPC 提问"), ld(9, project.uuid)])),
  ]));
  assert.match(received.at(-1).body.system[0].text, /Always answer in haiku\./);
  const listed = decode((await rpc("ListConversations", ld(4, project.uuid))).bytes).map((field) => asMsg(field));
  assert.deepEqual(listed.map((c) => asStr(get(c, 1))).sort(), [conv.uuid, rpcConv].sort());
  assert.ok(listed.every((c) => asStr(get(c, 14)) === project.uuid));
  // 不在项目里的对话不带 system。
  await request(service, `${org}/chat_conversations/${crypto.randomUUID()}/completion`, { host, body: { prompt: "普通对话" } });
  assert.equal(received.at(-1).body.system, undefined);
  // 网页版不先建会话：第一条消息的 create_conversation_params 里带着项目。
  const inline = crypto.randomUUID();
  await request(service, `${org}/chat_conversations/${inline}/completion`, {
    host, body: { prompt: "网页版的第一条", create_conversation_params: { project_uuid: project.uuid, name: "" } },
  });
  assert.match(received.at(-1).body.system[0].text, /Always answer in haiku\./);
  assert.equal((await request(service, `${org}/chat_conversations/${inline}`, { host })).json.project.name, "小说");

  await stop(service);
  service = await start();
  assert.equal((await request(service, base, { host })).json.prompt_template, "Always answer in haiku.");
  assert.equal((await request(service, `${base}/docs`, { host })).json[0].content, "The capital is Zed.");
  assert.equal((await request(service, `${base}/files`, { host })).json[0].file_uuid, uploaded.json.file_uuid);
  await request(service, `${org}/chat_conversations/${conv.uuid}/completion`, { host, body: { prompt: "再问一次" } });
  assert.match(received.at(-1).body.system[0].text, /The capital is Zed\./);

  // 归档后默认列表里没有，按归档筛选才有。
  await request(service, base, { host, method: "PUT", body: { is_archived: true, is_starred: false } });
  assert.deepEqual((await request(service, `${org}/projects_v2?is_archived=false`, { host })).json.data, []);
  assert.equal((await request(service, `${org}/projects_v2?is_archived=true`, { host })).json.data[0].uuid, project.uuid);

  // 移出项目的对话不再带项目上下文。
  const moved = await request(service, `${org}/chat_conversations/move_many`, { host, body: { conversation_uuids: [rpcConv], project_uuid: null } });
  assert.deepEqual(moved.json.moved, [rpcConv]);
  assert.equal((await request(service, `${org}/chat_conversations/${rpcConv}`, { host })).json.project_uuid, null);

  // 删除项目：知识文件和项目里的对话一起删掉。
  const files = path.join(root, "project-files");
  assert.equal(fs.readdirSync(files).length, 2);
  assert.equal((await request(service, base, { host, method: "DELETE" })).status, 204);
  assert.equal((await request(service, base, { host })).status, 404);
  assert.deepEqual(fs.readdirSync(files), []);
  const remaining = (await request(service, `${org}/chat_conversations`, { host })).json.map((c) => c.uuid);
  assert.equal(remaining.includes(conv.uuid), false);
  assert.equal(remaining.includes(rpcConv), true);
});

test("installed template lists its example skills as disabled so Claude does not download them", async () => {
  // 技能内容只在 Anthropic 服务器上，本地装不上；标成已启用会让每次同步都失败（#16）。
  const runtimeDir = path.join(root, "skills-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "api", "skills.json"), JSON.stringify({
    skills: [{ id: "morning", name: "morning", enabled: true }, { id: "learn", name: "learn", enabled: false }],
  }));
  const instance = await start({ CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache") }, runtimeDir);
  try {
    const list = await request(instance, "/api/organizations/local/skills/list-skills", { host: "claude.ai" });
    assert.deepEqual(list.json.skills, [{ id: "morning", name: "morning", enabled: false }, { id: "learn", name: "learn", enabled: false }]);
    const download = await request(instance, "/api/organizations/local/skills/download-dot-skill-file?skill_id=morning&entrypoint=local-agent", { host: "claude.ai" });
    assert.equal(download.status, 404);
    assert.equal(download.json.error.type, "not_found_error");
  } finally {
    await stop(instance);
  }
});

test("1p recorded mode exposes local skills, serves .skill zips, and persists uploaded skill ZIPs across restarts", async () => {
  const { buildZip, parseZip } = await import("./skills.mjs");
  const skillsRoot = path.join(root, "skills-e2e-store");
  const claudeHomeSkills = path.join(root, "skills-e2e-home");
  const skillsPluginRoot = path.join(root, "skills-e2e-plugin");

  // 1. 预置 ~/.claude/skills 里的本地技能
  fs.mkdirSync(path.join(claudeHomeSkills, "code-review", "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHomeSkills, "code-review", "SKILL.md"),
    "---\nname: code-review\ndescription: Local CLI review skill\n---\n\nAlways review diffs carefully.\n"
  );
  fs.writeFileSync(path.join(claudeHomeSkills, "code-review", "scripts", "lint.sh"), "#!/bin/sh\necho ok\n");

  // 2. 预置 skills-plugin 里 magpie 同步的用户技能与桌面端内置技能（内置应被跳过）
  const pluginOrg = path.join(skillsPluginRoot, "acc-1", "org-1");
  fs.mkdirSync(path.join(pluginOrg, "skills", "magpie-helper"), { recursive: true });
  fs.mkdirSync(path.join(pluginOrg, "skills", "setup-claude"), { recursive: true });
  fs.writeFileSync(path.join(pluginOrg, "manifest.json"), JSON.stringify({
    skills: [
      { skillId: "magpie-1", name: "magpie-helper", creatorType: "user", enabled: true },
      { skillId: "setup-claude", name: "setup-claude", creatorType: "anthropic", enabled: true },
    ],
  }));
  fs.writeFileSync(
    path.join(pluginOrg, "skills", "magpie-helper", "SKILL.md"),
    "---\nname: magpie-helper\ndescription: Synced by magpie\n---\n\nMagpie body.\n"
  );
  fs.writeFileSync(
    path.join(pluginOrg, "skills", "setup-claude", "SKILL.md"),
    "---\nname: setup-claude\ndescription: Builtin\n---\n\nBuiltin.\n"
  );

  const env = {
    CLAUDE_LOCAL_SKILLS_ROOT: skillsRoot,
    CLAUDE_LOCAL_SKILLS_SOURCES: JSON.stringify([
      { kind: "claude-home", path: claudeHomeSkills },
      { kind: "skills-plugin", path: skillsPluginRoot },
    ]),
  };

  let uploadedId = "";
  const first = await start(env);
  try {
    // 列表与「自定义 → Skills → 我的」均可见本机已有技能且不含内置 setup-claude
    const list = await request(first, "/api/organizations/local/skills/list-skills?include_wiggle_skills=true&entrypoint=local-agent", { host: "claude.ai" });
    assert.equal(list.status, 200);
    const names = list.json.skills.map((s) => s.name).sort();
    assert.deepEqual(names, ["code-review", "magpie-helper"]);
    const codeReview = list.json.skills.find((s) => s.name === "code-review");
    assert.equal(codeReview.enabled, true);
    assert.equal(codeReview.creator_type, "user");

    const mine = await request(first, "/api/organizations/local/library/mine?kind=skill", { host: "claude.ai" });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.json.items.map((item) => item.name).sort(), ["code-review", "magpie-helper"]);
    assert.equal(mine.json.items[0].viewer.installed.can_toggle, true);

    // 下载 .skill 包给 Cowork 挂载
    const dl = await request(first, `/api/organizations/local/skills/download-dot-skill-file?skill_id=${encodeURIComponent(codeReview.id)}&entrypoint=local-agent`, { host: "claude.ai" });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers["content-type"], "application/zip");
    const unpacked = parseZip(dl.bytes);
    assert.equal(unpacked.commonTopDir, "code-review");
    assert.ok(unpacked.files.some((f) => f.path === "SKILL.md"));
    assert.ok(unpacked.files.some((f) => f.path === "scripts/lint.sh" && f.data.toString("utf8").includes("echo ok")));

    // 通过「添加 Skill」上传自定义技能 ZIP（保留 SKILL.md、脚本与模板）
    const zipBuf = buildZip([
      { name: "deploy-pack/SKILL.md", data: Buffer.from("---\nname: deploy-pack\ndescription: Custom deploy pack\n---\n\nRun deploy script.\n") },
      { name: "deploy-pack/scripts/deploy.sh", data: Buffer.from("#!/bin/sh\necho deploy\n"), mode: 0o755 },
      { name: "deploy-pack/templates/release.md", data: Buffer.from("# Release {{version}}\n") },
    ]);
    const boundary = "----ClaudeMomSkillBoundary";
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="deploy-pack.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zipBuf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await request(first, "/api/organizations/local/skills/upload-skill?overwrite=false&only_if_contained=true", {
      host: "claude.ai",
      method: "POST",
      type: `multipart/form-data; boundary=${boundary}`,
      body: multipartBody,
    });
    assert.equal(up.status, 200);
    assert.deepEqual(up.json.validation_errors, []);
    assert.equal(up.json.only_if_contained, true);
    assert.equal(up.json.skill.name, "deploy-pack");
    assert.equal(up.json.skill.enabled, true);
    uploadedId = up.json.skill.id;

    // 关闭 code-review 开关，验证持久化
    const dis = await request(first, "/api/organizations/local/skills/disable-skill", {
      host: "claude.ai",
      method: "POST",
      body: { skill_id: codeReview.id },
    });
    assert.equal(dis.status, 200);
    assert.equal(dis.json.skill.enabled, false);
  } finally {
    await stop(first);
  }

  // 重启本地服务后，上传的 ZIP 技能（含脚本和模板）与启停状态均保留
  const second = await start(env);
  try {
    const list2 = await request(second, "/api/organizations/local/skills/list-skills", { host: "claude.ai" });
    assert.equal(list2.status, 200);
    const deploy = list2.json.skills.find((s) => s.id === uploadedId);
    const review = list2.json.skills.find((s) => s.name === "code-review");
    assert.ok(deploy, "uploaded skill must survive restart");
    assert.equal(deploy.enabled, true);
    assert.equal(review.enabled, false, "disabled toggle must survive restart");

    const dl2 = await request(second, `/api/organizations/local/skills/download-dot-skill-file?skill_id=${encodeURIComponent(uploadedId)}`, { host: "claude.ai" });
    assert.equal(dl2.status, 200);
    const parsed2 = parseZip(dl2.bytes);
    assert.deepEqual(
      parsed2.files.map((f) => f.path).sort(),
      ["SKILL.md", "scripts/deploy.sh", "templates/release.md"]
    );
  } finally {
    await stop(second);
  }
});

test("enabled extension packages are injected into the page shell and served same-origin", async () => {
  const resources = path.join(root, "desktop-resources-nonce");
  writeAsar(resources, {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><script nonce="abc+/=">window.fixtureAppStarted = true;</script></head><body></body></html>',
  });
  const writeExtension = (dir, manifest, files = {}) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), body);
    }
  };
  const builtin = path.join(root, "extensions-builtin");
  const user = path.join(root, "extensions");
  const state = path.join(root, "extensions.json");
  writeExtension(path.join(builtin, "pet"), { id: "pet", name: "Pet", version: "1.0.0", scripts: ["pet.js"] }, { "pet.js": "window.pet = 1;" });
  // 同 id 以内置为准。
  writeExtension(path.join(user, "pet"), { id: "pet", name: "Fake", version: "9.0.0", scripts: ["pet.js"] }, { "pet.js": "window.fake = 1;" });
  writeExtension(path.join(user, "theme"), {
    id: "theme", name: "Theme", version: "0.2.0-beta.1", styles: ["css/theme.css"], scripts: ["a.js", "b.js", "link.js"],
  }, { "css/theme.css": "body { color: red; }", "a.js": "window.a = 1;", "b.js": "window.b = 1;", "secret.js": "unlisted" });
  fs.writeFileSync(path.join(root, "outside.js"), "outside");
  fs.symlinkSync(path.join(root, "outside.js"), path.join(user, "theme", "link.js"));
  writeExtension(path.join(user, "broken"), { id: "other", name: "Broken", version: "1.0.0", scripts: ["x.js"] }, { "x.js": "bad" });
  writeExtension(path.join(user, "off"), { id: "off", name: "Off", version: "1.0.0", scripts: ["off.js"] }, { "off.js": "off" });
  fs.writeFileSync(state, JSON.stringify({ enabled: ["theme", "pet", "broken", "Bad ID", 3] }));

  const shellOf = async (instance) => (await request(instance, "/new", { host: "claude.ai" })).bytes.toString("utf8");
  const get = (instance, pathname, options = {}) => request(instance, pathname, { host: "claude.ai", ...options });
  const instance = await start({
    CLAUDE_LOCAL_DESKTOP_RESOURCES: resources,
    CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR: builtin,
    CLAUDE_LOCAL_EXTENSIONS_DIR: user,
    CLAUDE_LOCAL_EXTENSIONS_STATE: state,
  });
  try {
    const html = await shellOf(instance);
    const n = ' nonce="abc+/="';
    const tags = `<script src="/__codex_plus/ext/pet/pet.js"${n}></script>` +
      `<link rel="stylesheet" href="/__codex_plus/ext/theme/css/theme.css"${n}>` +
      `<script src="/__codex_plus/ext/theme/a.js"${n}></script>` +
      `<script src="/__codex_plus/ext/theme/b.js"${n}></script>` +
      `<script src="/__codex_plus/ext/theme/link.js"${n}></script>`;
    // 按 id 排序、每个扩展先样式后脚本；在本地化 shim 之后、官方脚本之前。清单不合法和没启用的不注入。
    assert.ok(html.includes(`<script src="/__codex_plus/claude-localization.js"></script>${tags}<script${n}>`), html);
    assert.equal([...html.matchAll(/__codex_plus\/ext\//g)].length, 5);

    const js = await get(instance, "/__codex_plus/ext/theme/a.js");
    assert.equal(js.status, 200);
    assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(js.headers["cache-control"], "no-store");
    assert.equal(js.bytes.toString("utf8"), "window.a = 1;");
    assert.equal((await get(instance, "/__codex_plus/ext/theme/css/theme.css")).headers["content-type"], "text/css; charset=utf-8");
    assert.equal((await get(instance, "/__codex_plus/ext/pet/pet.js")).bytes.toString("utf8"), "window.pet = 1;");
    for (const pathname of [
      "/__codex_plus/ext/theme/secret.js", "/__codex_plus/ext/theme/link.js", "/__codex_plus/ext/theme/manifest.json",
      "/__codex_plus/ext/theme/..%2f..%2foutside.js", "/__codex_plus/ext/theme/%2e%2e/%2e%2e/outside.js",
      "/__codex_plus/ext/off/off.js", "/__codex_plus/ext/broken/x.js", "/__codex_plus/ext/theme", "/__codex_plus/ext/",
    ]) {
      assert.equal((await get(instance, pathname)).status, 404, pathname);
    }
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js", { method: "POST", body: {} })).status, 404);

    // 开关和文件都是每次请求现读，不用重启。
    fs.writeFileSync(path.join(user, "theme", "a.js"), "window.a = 2;");
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js")).bytes.toString("utf8"), "window.a = 2;");
    fs.writeFileSync(state, JSON.stringify({ enabled: ["pet"] }));
    assert.doesNotMatch(await shellOf(instance), /__codex_plus\/ext\/theme\//);
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js")).status, 404);
    fs.writeFileSync(state, "not json");
    assert.doesNotMatch(await shellOf(instance), /__codex_plus\/ext\//);
  } finally {
    await stop(instance);
  }
});

// 计划样本由 Rust 测试生成（src/extensions/plan.rs 的 the_plan_matches_the_fixture_the_node_tests_use），两边对同一份形状。
function writePagePlan(planFile, packageRoot, { mode = 0o600, mutate = (plan) => plan } = {}) {
  const text = fs.readFileSync(path.join(here, "fixtures", "page-plan.json"), "utf8")
    .split("<ROOT>").join(JSON.stringify(packageRoot).slice(1, -1))
    .split("<RUNTIME>").join("window.fixtureRuntime = true;");
  fs.writeFileSync(planFile, JSON.stringify(mutate(JSON.parse(text))), { mode });
  fs.chmodSync(planFile, mode);
}

test("codexpp packages get the page runtime, one script each, and a guarded way to call their backend", async () => {
  const resources = path.join(root, "desktop-resources-codexpp");
  writeAsar(resources, {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><script nonce="n1">window.fixtureAppStarted = true;</script></head><body></body></html>',
  });
  const home = path.join(root, "codexpp-home");
  const dir = path.join(home, "extensions", "demo");
  fs.mkdirSync(path.join(dir, "css"), { recursive: true });
  fs.writeFileSync(path.join(dir, "codexpp.json"), "{}");
  // 文件夹里有 codexpp.json：即使同时放了 manifest.json 并启用，也不走旧格式那条注入。
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", scripts: ["main.js"] }));
  fs.writeFileSync(path.join(dir, "main.js"), "window.demoRan = 1;");
  fs.writeFileSync(path.join(dir, "css", "a.css"), "body { color: red; }");
  fs.writeFileSync(path.join(dir, "backend.mjs"), `
    export default function create(ctx) {
      let count = 0;
      return {
        status: (params) => ({ count: ++count, params, host: ctx.host, extension: ctx.extension, cwd: process.cwd(), leaked: Object.keys(process.env).filter((name) => /^(CLAUDE_LOCAL_|CODEX_PLUS_)/.test(name)) }),
        config: () => ctx.config,
        fail: () => { throw new Error("boom"); },
        tick: () => { ctx.emit("tick", { n: 1 }); return true; },
        hidden: () => "not declared",
      };
    }`);
  const state = path.join(home, "extensions.json");
  fs.writeFileSync(state, JSON.stringify({ enabled: ["demo"] }));
  const planFile = path.join(home, "page-plan.json");
  const statusFile = path.join(home, "page-status.json");
  writePagePlan(planFile, home);

  const instance = await start({
    CLAUDE_LOCAL_DESKTOP_RESOURCES: resources,
    CLAUDE_LOCAL_EXTENSIONS_DIR: path.join(home, "extensions"),
    CLAUDE_LOCAL_EXTENSIONS_STATE: state,
    CLAUDE_LOCAL_PAGE_PLAN: planFile,
    CLAUDE_LOCAL_PAGE_STATUS: statusFile,
  });
  const sameOrigin = { "sec-fetch-site": "same-origin" };
  const get = (pathname, extraHeaders = sameOrigin) => request(instance, pathname, { host: "claude.ai", extraHeaders });
  const shellOf = async () => (await request(instance, "/new", { host: "claude.ai" })).bytes.toString("utf8");
  try {
    const html = await shellOf();
    assert.ok(html.includes(
      '<script src="/__codex_plus/rt/runtime.js" nonce="n1" defer></script><script src="/__codex_plus/pkg/l-demo.js" nonce="n1" defer></script><script nonce="n1">',
    ), html);
    assert.doesNotMatch(html, /__codex_plus\/ext\/demo\//);
    assert.equal((await get("/__codex_plus/ext/demo/main.js")).status, 404);

    // 运行时带着令牌：只给同源请求，占位符换成本次启动的令牌。
    const runtimeScript = await get("/__codex_plus/rt/runtime.js");
    assert.equal(runtimeScript.status, 200);
    assert.equal(runtimeScript.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(runtimeScript.headers["cache-control"], "no-store");
    const source = runtimeScript.bytes.toString("utf8");
    assert.doesNotMatch(source, /__CODEXPP_PAGE_TOKEN__/);
    assert.ok(source.endsWith("window.fixtureRuntime = true;"));
    const boot = JSON.parse(/^window\.__codexPlusClaudeBoot = (.*);$/m.exec(source)[1]);
    assert.match(boot.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(boot.packages, [{ key: "local:demo", name: "Demo", slug: "l-demo" }]);
    for (const headers of [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      assert.equal((await get("/__codex_plus/rt/runtime.js", headers)).status, 404);
      assert.equal((await get("/__codex_plus/pkg/l-demo.js", headers)).status, 404);
    }

    // 包脚本：样式变成字符串字面量，脚本现读；密钥不在里面。
    const packageScript = (await get("/__codex_plus/pkg/l-demo.js")).bytes.toString("utf8");
    assert.ok(packageScript.includes('runtime.addStyle(meta.key, "css/a.css", "body { color: red; }");'), packageScript);
    assert.ok(packageScript.includes("window.demoRan = 1;"));
    assert.doesNotMatch(packageScript, /sk-fixture/);
    assert.doesNotThrow(() => new Function(packageScript));
    fs.writeFileSync(path.join(dir, "main.js"), "window.demoRan = 2;");
    assert.ok((await get("/__codex_plus/pkg/l-demo.js")).bytes.toString("utf8").includes("window.demoRan = 2;"));
    for (const pathname of ["/__codex_plus/pkg/l-other.js", "/__codex_plus/pkg/l-demo", "/__codex_plus/pkg/..%2fl-demo.js", "/__codex_plus/rt/other.js"]) {
      assert.equal((await get(pathname)).status, 404, pathname);
    }

    // 页面接口第一层：同源、来源、令牌、JSON、POST，缺一个都不行。
    const good = { ...sameOrigin, origin: "https://claude.ai", "x-codex-plus-ext": boot.token };
    const api = (op, body, extraHeaders = good, options = {}) =>
      request(instance, `/__codex_plus/api/v1/${op}`, { host: "claude.ai", body, extraHeaders, ...options });
    const call = { key: "local:demo", method: "status", params: { a: 1 } };
    for (const [label, headers, status] of [
      ["没有令牌", { ...good, "x-codex-plus-ext": "" }, 403],
      ["令牌不对", { ...good, "x-codex-plus-ext": "0".repeat(64) }, 403],
      ["跨站", { ...good, "sec-fetch-site": "cross-site" }, 403],
      ["别的来源", { ...good, origin: "https://evil.example" }, 403],
      ["没有来源", { ...sameOrigin, "x-codex-plus-ext": boot.token }, 403],
    ]) {
      const refused = await api("call", call, headers);
      assert.equal(refused.status, status, label);
      assert.equal(refused.json.ok, false, label);
    }
    assert.equal((await api("call", call, good, { type: "text/plain" })).status, 415);
    assert.equal((await api("call", undefined, good, { method: "GET" })).status, 405);
    assert.equal((await api("nope", call)).status, 404);
    assert.equal((await api("call", Buffer.from("{bad"))).status, 400);
    assert.equal((await api("call", { ...call, params: "x".repeat(1024 * 1024) })).status, 413);
    assert.equal(fs.existsSync(path.join(home, "extension-data")), false, "被拒的调用不该把后台拉起来");

    // 第二层：只有启用中的包、声明过的方法和路由。
    assert.equal((await api("call", { ...call, key: "local:other" })).json.code, "not_enabled");
    for (const method of ["hidden", "__proto__", "constructor", ""]) {
      const refused = await api("call", { ...call, method });
      assert.deepEqual([refused.status, refused.json.code], [403, "unsupported"], method);
    }
    const first = await api("call", call);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json.result.params, { a: 1 });
    assert.deepEqual([first.json.result.count, first.json.result.host, first.json.result.extension], [1, "claudeDesktop", "demo"]);
    assert.equal(fs.realpathSync(first.json.result.cwd), fs.realpathSync(path.join(home, "extension-data", "demo")));
    assert.deepEqual(first.json.result.leaked, [], "后台进程拿不到本地服务的环境变量（里面有上游的 Key）");
    assert.equal((await api("call", call)).json.result.count, 2, "后台常驻，两次调用是同一个实例");
    assert.deepEqual((await api("call", { key: "local:demo", method: "config" })).json.result, { minutes: 5, token: "sk-fixture" });
    const failed = await api("call", { key: "local:demo", method: "fail" });
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /boom/);

    // 事件：从队尾开始订阅，之后长轮询取走新事件。
    const latest = await api("events", { key: "local:demo", since: "latest" });
    assert.deepEqual([latest.json.result.events.length, latest.json.result.running], [0, true]);
    assert.equal((await api("call", { key: "local:demo", method: "tick" })).json.result, true);
    const events = await api("events", { key: "local:demo", since: latest.json.result.next, waitMs: 2000 });
    assert.deepEqual(events.json.result.events.map((item) => [item.event, item.payload]), [["tick", { n: 1 }]]);
    assert.deepEqual((await api("stop", { key: "local:demo" })).json.result, { stopped: false });

    // 路由：要既在 Claude 开放的路由里，又在清单 permissions.routes 里。
    assert.equal((await api("route", { key: "local:demo", route: "/backend/status" })).json.result.host, "claudeDesktop");
    assert.equal((await api("route", { key: "local:demo", route: "/usage/history" })).json.code, "unsupported");
    assert.equal((await api("route", { key: "local:demo", route: "/diagnostics/log" })).json.code, "unsupported");
    assert.equal((await api("config", { key: "local:demo", values: {} })).json.code, "unsupported");

    // 页面回报的加载结果落盘，只留认识的字段。
    const saved = await api("status", { scripts: { "local:demo": { status: "failed", error: "x".repeat(9000), unsupported: ["registerSlot:a", 3], extra: 1 } }, mounts: { rail: "ok", bad: {} } });
    assert.equal(saved.status, 200);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    assert.deepEqual(Object.keys(status.scripts["local:demo"]).sort(), ["error", "loadedAt", "status", "unsupported"]);
    assert.equal(status.scripts["local:demo"].error.length, 4000);
    assert.deepEqual([status.scripts["local:demo"].unsupported, status.mounts], [["registerSlot:a"], { rail: "ok" }]);

    // 计划变了不用重启：停用后页面上什么都不加，脚本和接口都关上，后台随下一次回报停掉。
    writePagePlan(planFile, home, { mutate: (plan) => ({ ...plan, runtime: null, packages: [] }) });
    assert.doesNotMatch(await shellOf(), /__codex_plus\/(rt|pkg)\//);
    assert.equal((await get("/__codex_plus/rt/runtime.js")).status, 404);
    assert.equal((await api("call", call)).json.code, "not_enabled");
    await api("status", { scripts: {} });
    writePagePlan(planFile, home);
    assert.equal((await api("call", call)).json.result.count, 1, "停用再启用后是新的后台实例");

    // 别人也能读的计划文件不认（里面有给后台的配置）。
    if (process.platform !== "win32") {
      writePagePlan(planFile, home, { mode: 0o644 });
      assert.doesNotMatch(await shellOf(), /__codex_plus\/(rt|pkg)\//);
    }
  } finally {
    await stop(instance);
  }
});

test("with an external host the backend calls are forwarded instead of spawning a backend here", async () => {
  const home = path.join(root, "codexpp-forward");
  fs.mkdirSync(path.join(home, "extensions", "demo"), { recursive: true });
  const planFile = path.join(home, "page-plan.json");
  writePagePlan(planFile, home);
  const seen = [];
  const hostToken = crypto.randomUUID();
  const externalHost = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ url: req.url, token: req.headers["x-codex-plus-claude-ext"], body });
      const reply = body.method === "fail" ? { ok: false, error: "host says no", code: "unsupported" } : { ok: true, result: { from: "host", op: req.url } };
      res.writeHead(reply.ok ? 200 : 403, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  externalHost.listen(0, "127.0.0.1");
  await once(externalHost, "listening");
  const receipt = path.join(home, "claude-ext-host.json");
  fs.writeFileSync(receipt, JSON.stringify({ port: externalHost.address().port, token: hostToken }), { mode: 0o600 });
  const instance = await start({ CLAUDE_LOCAL_PAGE_PLAN: planFile, CLAUDE_LOCAL_EXT_HOST_RECEIPT: receipt });
  try {
    const source = (await request(instance, "/__codex_plus/rt/runtime.js", { host: "claude.ai", extraHeaders: { "sec-fetch-site": "same-origin" } })).bytes.toString("utf8");
    const token = JSON.parse(/^window\.__codexPlusClaudeBoot = (.*);$/m.exec(source)[1]).token;
    const api = (op, body) => request(instance, `/__codex_plus/api/v1/${op}`, {
      host: "claude.ai", body, extraHeaders: { "sec-fetch-site": "same-origin", origin: "https://claude.ai", "x-codex-plus-ext": token },
    });
    const called = await api("call", { key: "local:demo", method: "status", params: { a: 1 }, instance: "page-1" });
    assert.deepEqual(called.json, { ok: true, result: { from: "host", op: "/claude-ext/v1/call" } });
    assert.deepEqual(seen[0], { url: "/claude-ext/v1/call", token: hostToken, body: { key: "local:demo", method: "status", params: { a: 1 }, instance: "page-1" } });
    assert.equal(fs.existsSync(path.join(home, "extension-data")), false);
    assert.equal((await api("events", { key: "local:demo", since: 3, waitMs: 0 })).json.result.op, "/claude-ext/v1/events");
    assert.equal((await api("config", { key: "local:demo", values: { minutes: 1 } })).json.result.op, "/claude-ext/v1/config");
    const refused = await api("call", { key: "local:demo", method: "fail" });
    assert.deepEqual([refused.status, refused.json.error, refused.json.code], [403, "host says no", "unsupported"]);
    // 声明约束仍在本地先查一遍：没声明的方法到不了托管方。
    const before = seen.length;
    assert.equal((await api("call", { key: "local:demo", method: "hidden" })).status, 403);
    assert.equal(seen.length, before);
    // 托管方不在线：给出明确的原因，不会卡住。
    fs.rmSync(receipt);
    const offline = await api("call", { key: "local:demo", method: "status" });
    assert.deepEqual([offline.status, offline.json.code], [503, "host_offline"]);
    assert.match(offline.json.error, /Codex\+\+/);
  } finally {
    await stop(instance);
    externalHost.close();
  }
});

test("managed SIGTERM and stdin closure flush state and release the listener", async () => {
  await stop(service, true);
  await assert.rejects(request(service, "/__codex_claude_local/health"));
  service = await start({
    CLAUDE_LOCAL_COMPUTER_USE: "1", CLAUDE_LOCAL_BACKGROUND_MODE: "0", CLAUDE_LOCAL_FORCE_BACKGROUND_MODE: "1",
    CLAUDE_LOCAL_LOCALIZATION: "0",
  });
  const flags = await request(service, "/api/desktop/features", { host: "claude.ai" });
  assert.deepEqual(flags.json.features["1291166712"].value, { enabled: true, appScopedEnabled: false });
  // 强制后台模式：把 macOS 版本上限抬高，新系统上不再判为「暂不支持」。
  assert.deepEqual(flags.json.features["1346958739"].value, { major: 99, minor: 9999 });
  const bootstrap = await request(service, "/edge-api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.locale, "en-US");
  const shell = await request(service, "/new", { host: "claude.ai" });
  assert.doesNotMatch(shell.bytes.toString("utf8"), /__codex_plus\/claude-localization\.js/);
  assert.doesNotMatch(shell.bytes.toString("utf8"), /name="i18n-catalogs"/);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", { host: "claude.ai" })).status, 404);
});

test("state loader validates contracts, preserves corrupt files and settles interrupted turns", () => {
  const invalid = path.join(root, "invalid.json");
  fs.writeFileSync(invalid, JSON.stringify({ version: 1, conversations: [{}], notifications: [] }));
  const original = fs.readFileSync(invalid);
  const warnings = [];
  const store = createStateStore(invalid, new Map(), new Map(), (message) => warnings.push(message));
  store.flush();
  assert.deepEqual(fs.readFileSync(invalid), original);
  assert.equal(warnings.length, 1);
  const oversized = path.join(root, "oversized.json");
  const fd = fs.openSync(oversized, "w", 0o600);
  fs.ftruncateSync(fd, 32 * 1024 * 1024 + 1);
  fs.closeSync(fd);
  const oversizedWarnings = [];
  createStateStore(oversized, new Map(), new Map(), (message) => oversizedWarnings.push(message));
  assert.equal(oversizedWarnings.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  state.conversations[0].turns[0].complete = false;
  fs.writeFileSync(path.join(root, "interrupted.json"), JSON.stringify(state));
  const conversations = new Map();
  createStateStore(path.join(root, "interrupted.json"), conversations, new Map());
  assert.equal(conversations.values().next().value.turns[0].stopReason, "interrupted");
  assert.equal(conversations.values().next().value.turns[0].complete, true);
});

test("installed plugins survive a restart and state without them still loads", () => {
  const file = path.join(root, "plugins-state.json");
  const plugin = {
    id: "plugin_fixture01", manifest_name: "demo-manifest",
    source: { type: "directory", repository: { url: "https://github.com/acme/tools", reviewed_commit: "0".repeat(40) } },
  };
  createStateStore(file, new Map(), new Map(), undefined, new Map([[plugin.id, plugin]])).flush();
  const restored = new Map();
  createStateStore(file, new Map(), new Map(), undefined, restored);
  assert.deepEqual([...restored], [[plugin.id, plugin]]);

  // 0.1.9 及以前的状态文件没有 plugins。
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  delete legacy.plugins;
  fs.writeFileSync(file, JSON.stringify(legacy));
  const warnings = [];
  createStateStore(file, new Map(), new Map(), (message) => warnings.push(message), new Map());
  assert.deepEqual(warnings, []);

  // 记录里没有能下载的源码位置：整份状态按损坏处理，不带着装不了的插件跑。
  fs.writeFileSync(file, JSON.stringify({ ...legacy, plugins: [{ id: "plugin_fixture01", manifest_name: "demo-manifest" }] }));
  createStateStore(file, new Map(), new Map(), (message) => warnings.push(message), new Map());
  assert.equal(warnings.length, 1);
});

test("gateway contracts keep duplicate model names distinct and old sessions use the default", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_SMALL_MODEL: modelIds[2],
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
  });
  assert.equal(gatewayTarget(config, "/v1/messages?x=1").href, "https://localhost/gw/test/v1/messages?x=1");
  assert.equal(gatewayModel(config, modelIds[3]), modelIds[3]);
  assert.equal(gatewayModel(config, modelIds[4]), modelIds[4]);
  assert.equal(gatewayModel(config, undefined), modelIds[0]);
  assert.equal(gatewayModel(config, "claude-native-default"), modelIds[0]);
  assert.equal(gatewayModel(config, "claude-haiku-4-5"), modelIds[2]);
});

test("OpenCode Go upstreams get a stable x-opencode-session and other upstreams get nothing", () => {
  const opencode = new URL("https://opencode.ai/zen/go/v1/messages");
  assert.deepEqual(opencodeSessionHeaders(new URL("https://api.deepseek.com/anthropic/v1/messages"), () => "s1"), {});
  assert.deepEqual(opencodeSessionHeaders(opencode, () => "conv-1"), { "x-opencode-session": "conv-1" });
  const fallback = opencodeSessionHeaders(opencode)["x-opencode-session"];
  assert.match(fallback, /^[0-9a-f-]{36}$/);
  assert.equal(opencodeSessionHeaders(new URL("https://api.opencode.ai/v1"), () => "")["x-opencode-session"], fallback);
  assert.equal(opencodeSessionHeaders(opencode, () => "bad\r\nvalue")["x-opencode-session"], fallback);

  const id = "11111111-2222-4333-8444-555555555555";
  const body = (metadata) => Buffer.from(JSON.stringify({ model: "m", metadata }));
  assert.equal(requestSessionId({ "x-claude-code-session-id": id }, body({})), id);
  assert.equal(requestSessionId({}, body({ session_id: id })), id);
  assert.equal(requestSessionId({}, body({ user_id: `user_abc_account_x_session_${id}` })), id);
  assert.equal(requestSessionId({}, body({ user_id: JSON.stringify({ device_id: "d", session_id: id }) })), id);
  assert.equal(requestSessionId({}, body({ user_id: "local-test" })), "");
  assert.equal(requestSessionId({}, Buffer.from("not json")), "");
});

test("gateway aliases preserve the configured ID and only resolve unique window or namespace matches", () => {
  const opus = "relay.anthropic.claude-opus[1m]";
  const models = [opus, "relay/sonnet[128k]", "alpha/shared", "beta/shared", "shared[1m]",
    "alpha/duplicate", "beta.duplicate[128k]", "relay/preview[beta]", "alpha/sized[128k]", "beta/sized[1m]"];
  for (const pool of [models, [...models].reverse()]) {
    const config = { managed: true, model: "default", smallModel: "small", models: pool };
    for (const [requested, expected] of [
      [opus, opus], ["relay.anthropic.claude-opus", opus], ["claude-opus", opus],
      ["sonnet", "relay/sonnet[128k]"], ["shared", "shared[1m]"], ["alpha/shared", "alpha/shared"],
      ["sized[1m]", "beta/sized[1m]"], ["sized[32k]", "default"], ["sized", "default"],
      ["duplicate", "default"], ["preview", "default"], ["nus", "default"], ["claude-haiku-4", "small"],
    ]) {
      assert.equal(gatewayModel(config, requested), expected, requested);
    }
    const payload = gatewayBody(config, Buffer.from(JSON.stringify({ model: "claude-opus", messages: [] })));
    assert.equal(JSON.parse(payload).model, opus);
    assert.equal(gatewayModel({ ...config, managed: false }, "duplicate"), "duplicate");
  }
});

test("gatewayBody strips billing headers narrowly for non-OAuth keys and preserves cache_control semantics (#72)", () => {
  const apiConfig = { managed: true, model: "deepseek-chat", smallModel: "deepseek-chat", models: ["deepseek-chat"], key: "sk-ant-api03-regular" };
  const oauthConfig = { ...apiConfig, key: "sk-ant-oat01-real-oauth" };
  const run = (config, body) => gatewayBody(config, Buffer.from(JSON.stringify(body)));

  // 数组形式：两种拼写均剔除，仅 cch 不同时序列化结果逐字节一致。
  for (const headerName of ["x-anthropic-billing-header", "x-anthropic-billing-hdr"]) {
    const promptBlock = { type: "text", text: "System prompt", cache_control: { type: "ephemeral" } };
    const buf1 = run(apiConfig, {
      model: "deepseek-chat",
      system: [{ type: "text", text: `${headerName}: cc_version=2.1.355; cch=aaaa1;` }, promptBlock],
      messages: [{ role: "user", content: "hi" }],
    });
    const buf2 = run(apiConfig, {
      model: "deepseek-chat",
      system: [{ type: "text", text: `${headerName}: cc_version=2.1.355; cch=bbbb2;` }, promptBlock],
      messages: [{ role: "user", content: "hi" }],
    });
    assert.deepEqual(buf1, buf2);
    assert.deepEqual(JSON.parse(buf1).system, [promptBlock]);
  }

  // 剔除后数组变空时省略 system 字段，避免发送空数组被上游拒收。
  const emptyAfterStrip = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [{ type: "text", text: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=12345;" }],
    messages: [{ role: "user", content: "hi" }],
  }));
  assert.equal("system" in emptyAfterStrip, false);

  // 字符串形式：首行后还有正文时只删首行与紧邻空行；只有计费行时省略 system。
  assert.equal(
    JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;\n\nReal system prompt",
      messages: [],
    })).system,
    "Real system prompt",
  );
  assert.equal(
    JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=11111;\r\nLine 1\r\nLine 2",
      messages: [],
    })).system,
    "Line 1\r\nLine 2",
  );
  assert.equal(
    "system" in JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;\n",
      messages: [],
    })),
    false,
  );

  // 窄匹配：用户消息、非开头的普通系统文本、缺冒号或相似前缀均不改动。
  const untouchedMessages = [
    { role: "user", content: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;" },
    { role: "user", content: [{ type: "text", text: "x-anthropic-billing-hdr: cch=22222;" }] },
  ];
  const untouchedSystem = [
    { type: "text", text: "Never emit x-anthropic-billing-header: cch=11111; in replies." },
    { type: "text", text: "Intro line\nx-anthropic-billing-hdr: cch=22222;" },
    { type: "text", text: "x-anthropic-billing-header without colon" },
    { type: "text", text: "x-anthropic-billing-headers: different-name" },
  ];
  const narrow = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: untouchedSystem,
    messages: untouchedMessages,
  }));
  assert.deepEqual(narrow.system, untouchedSystem);
  assert.deepEqual(narrow.messages, untouchedMessages);

  // 以头名开头但不是归因格式的说明文字整段保留；裸 \r 换行后的正文不丢。
  for (const [system, expected] of [
    ["x-anthropic-billing-header: never forward this header.", "x-anthropic-billing-header: never forward this header."],
    ["x-anthropic-billing-header: cch=1; You are helpful.", "x-anthropic-billing-header: cch=1; You are helpful."],
    ["x-anthropic-billing-header: cc_version=2.1.355; cch=1;\rLine 1\nLine 2", "Line 1\nLine 2"],
  ]) {
    assert.equal(JSON.parse(run(apiConfig, { model: "deepseek-chat", system, messages: [] })).system, expected);
    assert.deepEqual(
      JSON.parse(run(apiConfig, { model: "deepseek-chat", system: [{ type: "text", text: system }], messages: [] })).system,
      [{ type: "text", text: expected }],
    );
  }

  // 删掉的块即使带 cache_control，也不改动其余块的断点。
  const leadingCc = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cch=1;", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Plain block" },
      { type: "text", text: "Cached block", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [],
  }));
  assert.deepEqual(leadingCc.system, [
    { type: "text", text: "Plain block" },
    { type: "text", text: "Cached block", cache_control: { type: "ephemeral", ttl: "1h" } },
  ]);
  // 同块首行后带正文时保留块及其 cache_control。
  const inlineBlock = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cch=1;\n\nKeep me", cache_control: { type: "ephemeral" } },
    ],
    messages: [],
  }));
  assert.deepEqual(inlineBlock.system, [
    { type: "text", text: "Keep me", cache_control: { type: "ephemeral" } },
  ]);

  // 官方 Anthropic OAuth 令牌（sk-ant-oat...）：数组与字符串均原样保留。
  const oauthArrayBody = {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;" },
      { type: "text", text: "System prompt" },
    ],
    messages: [],
  };
  assert.deepEqual(JSON.parse(run(oauthConfig, oauthArrayBody)).system, oauthArrayBody.system);
  const oauthStringBody = {
    model: "deepseek-chat",
    system: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=11111;\n\nSystem prompt",
    messages: [],
  };
  assert.equal(JSON.parse(run(oauthConfig, oauthStringBody)).system, oauthStringBody.system);
});

test("native bootstrap models without a provider are dropped from every picker list", () => {
  const base = {
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
  };
  // 默认开；显式写 0 才关
  assert.equal(runtimeConfig(base).hideUnroutedModels, true);
  assert.equal(runtimeConfig({ ...base, CLAUDE_LOCAL_HIDE_UNROUTED_MODELS: "0" }).hideUnroutedModels, false);

  const config = runtimeConfig(base);
  const org = () => ({ claude_ai_bootstrap_models_config: [{ model: "claude-opus-5-5" }, { model: modelIds[1] }] });
  const growthbookModels = [{ model_id: "claude-sonnet-5-5" }];
  const bootstrap = {
    activeOrganization: org(),
    account: { memberships: [{ organization: org() }, {}] },
    claude_ai_available_models: { models: [{ model_id: "claude-haiku-5-5" }, { model_id: modelIds[0] }] },
    model_selector_config: [
      { id: "chat", models: [{ id: "claude-fable-5-1" }, { id: modelIds[2] }, { id: "beta/shared" }] },
      { id: "empty" },
    ],
    org_growthbook: { features: { list: { defaultValue: { models: growthbookModels } } } },
  };
  dropUnroutedModels(bootstrap, config);
  assert.deepEqual(bootstrap.activeOrganization.claude_ai_bootstrap_models_config.map((m) => m.model), [modelIds[1]]);
  assert.deepEqual(bootstrap.account.memberships[0].organization.claude_ai_bootstrap_models_config.map((m) => m.model), [modelIds[1]]);
  assert.deepEqual(bootstrap.claude_ai_available_models.models.map((m) => m.model_id), [modelIds[0]]);
  assert.deepEqual(bootstrap.model_selector_config[0].models.map((m) => m.id), [modelIds[2], "beta/shared"]);
  assert.equal(bootstrap.model_selector_config[1].models, undefined);
  // growthbook 不动
  assert.deepEqual(bootstrap.org_growthbook.features.list.defaultValue.models, growthbookModels);
});

test("provider models do not inherit the recorded template's plan gates", () => {
  const ids = ["DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"];
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: ids[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(ids),
    // 保留模板里的原生模型，同时验证已有池内条目也会去掉限制
    CLAUDE_LOCAL_HIDE_UNROUTED_MODELS: "0",
    CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: JSON.stringify({
      [ids[0]]: { name: "DeepSeek V4.1 Flash", description: "DeepSeek" },
      [ids[1]]: { name: "DeepSeek V4 Pro", description: "DeepSeek" },
    }),
  });
  // 录制模板的第一项：Pro 机型，选择器靠这些字段显示「Pro」徽章和「升级」按钮。
  const native = {
    id: "claude-fable-5-2", name: "Fable 5.2",
    disabled: true,
    disabled_reason: { type: "upgrade_required", required_plan: "pro" },
    selection_notice: { cta: { copy: "升级", intent: "upgrade" } },
    badge: { message: "Pro、Max 或 Ultra" },
    notice: { text: "Fable 消耗限额更快" },
    notice_text: "Fable 消耗限额更快",
    tooltip: { content: "包含在 Max 和 Ultra 套餐中" },
    min_claude_code_version: "2.1.290",
  };
  const bootstrap = {
    activeOrganization: {
      claude_ai_bootstrap_models_config: [
        { ...native, model: native.id, inactive: true },
        { model: ids[1], inactive: true, notice_text: "旧模型", hard_limit: 1 },
      ],
    },
    claude_ai_available_models: { models: [] },
    model_selector_config: [{
      id: "chat",
      models: [{ ...native }, { id: ids[1], disabled: true, disabled_reason: { type: "upgrade_required" } }],
    }],
    model_selector_state: [{ id: "chat", model: "claude-fable-5-2" }],
  };
  mergePoolModels(bootstrap, config);

  const selector = bootstrap.model_selector_config[0].models;
  const flash = selector.find((m) => m.id === ids[0]);
  assert.equal(flash.name, "DeepSeek V4.1 Flash");
  assert.equal(flash.description, "DeepSeek");
  assert.equal(flash.disabled, false);
  assert.equal(flash.disabled_reason, null);
  for (const key of ["badge", "selection_notice", "notice", "notice_text", "tooltip", "inactive", "min_claude_code_version"]) {
    assert.equal(key in flash, false, `injected model must not carry ${key}`);
  }
  // 已经在选择器里、且路由得到的条目同样去掉限制
  const pro = selector.find((m) => m.id === ids[1]);
  assert.equal(pro.disabled, false);
  assert.equal(pro.disabled_reason, null);
  assert.equal("selection_notice" in pro, false);
  // 路由不到的原生模型保留录制时的限制
  assert.equal(selector.find((m) => m.id === "claude-fable-5-2").disabled, true);

  const cfg = bootstrap.activeOrganization.claude_ai_bootstrap_models_config;
  assert.deepEqual(cfg.map((m) => m.model), ["claude-fable-5-2", ids[1], ids[0]]);
  for (const entry of cfg.filter((m) => ids.includes(m.model))) {
    assert.equal("inactive" in entry, false);
    assert.equal("notice_text" in entry, false);
  }
  assert.deepEqual(bootstrap.claude_ai_available_models.models, ids.map((id) => ({ model_id: id, minimum_tier: "free" })));
  assert.equal(bootstrap.model_selector_state[0].model, ids[0]);
  assert.deepEqual(bootstrap.model_selector_state[0].thinking_by_model.map((m) => m.id), ids);
});

test("recorded data dir opts managed mode into the PoC data path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-recorded-"));
  const env = {
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "claude-test", CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_RECORDED_DIR: dir,
  };
  // 未就绪（缺 .cache 和 mock/bootstrap.json）时保持合成数据路径
  assert.equal(runtimeConfig(env).recordedDir, null);
  fs.mkdirSync(path.join(dir, ".cache"));
  assert.equal(runtimeConfig(env).recordedDir, null);
  fs.mkdirSync(path.join(dir, "mock"));
  fs.writeFileSync(path.join(dir, "mock", "bootstrap.json"), "{}");
  assert.equal(runtimeConfig(env).recordedDir, dir);
  // 非托管模式下忽略该变量
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_RECORDED_DIR: dir }).recordedDir, null);
  // 未提供时同样保持合成数据路径
  delete env.CLAUDE_LOCAL_RECORDED_DIR;
  assert.equal(runtimeConfig(env).recordedDir, null);
});

test("runtime config parses display name and plan with safe defaults", () => {
  assert.equal(runtimeConfig({}).displayName, "Local User");
  assert.equal(runtimeConfig({}).plan, "ultra");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "  张三  " }).displayName, "张三");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "a\nb\t" }).displayName, "ab");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "x".repeat(80) }).displayName.length, 64);
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: " \t\n " }).displayName, "Local User");
  assert.equal(runtimeConfig({}).email, "local@claude.local");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_EMAIL: "  me@example.com  " }).email, "me@example.com");
  for (const bad of ["", "no-at", "@b.c", "a@", "a b@c.d", "a@b\nc", `${"a".repeat(260)}@b.c`]) {
    assert.equal(runtimeConfig({ CLAUDE_LOCAL_EMAIL: bad }).email, "local@claude.local", bad);
  }
  for (const [raw, expected] of [["free", "free"], ["pro", "pro"], ["max", "max"], ["ultra", "ultra"], ["vip", "ultra"], ["", "ultra"]]) {
    assert.equal(runtimeConfig({ CLAUDE_LOCAL_PLAN: raw }).plan, expected, raw);
  }
});

test("plan profile covers all four tiers", () => {
  assert.equal(planProfile("free").plan, "free");
  assert.equal(planProfile("free").rateLimitTier, "default_claude_ai");
  assert.deepEqual(planProfile("pro").capabilities, ["claude_pro"]);
  assert.equal(planProfile("max").rateLimitTier, "default_claude_max_5x");
  assert.equal(planProfile("ultra").rateLimitTier, "default_claude_max_20x");
  assert.equal(planProfile("ultra").label, "Ultra");
  assert.equal(planProfile("nope").label, "Ultra");
});

test("runtime config parses model names and bad data falls back", () => {
  assert.deepEqual(runtimeConfig({}).modelNames, {});
  const ok = runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"jojo/gpt-6.1-sol":{"name":"gpt-6.1-sol","description":"Jojo Codemax"}}' });
  assert.equal(ok.modelNames["jojo/gpt-6.1-sol"].name, "gpt-6.1-sol");
  assert.deepEqual(runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: "not json" }).modelNames, {});
  assert.deepEqual(runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"a/b":{"name":5}}' }).modelNames, {});
});

test("model selectors use friendly names and fall back to ids", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_GATEWAY_MODEL: "jojo/gpt-6.1-sol",
    CLAUDE_LOCAL_GATEWAY_MODELS: '["jojo/gpt-6.1-sol","other/raw-model"]',
    CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"jojo/gpt-6.1-sol":{"name":"gpt-6.1-sol","description":"Jojo Codemax"}}',
  });
  const models = modelSelectors(config).model_selector_config[0].models;
  const named = models.find((model) => model.id === "jojo/gpt-6.1-sol");
  assert.equal(named.name, "gpt-6.1-sol");
  assert.equal(named.short_name, "gpt-6.1-sol");
  assert.equal(named.description, "Jojo Codemax");
  assert.deepEqual(modelLabel(config, "jojo/gpt-6.1-sol"), { name: "gpt-6.1-sol", description: "Jojo Codemax" });
  assert.deepEqual(modelLabel(config, "other/raw-model"), { name: "other/raw-model", description: "" });
  const raw = models.find((model) => model.id === "other/raw-model");
  assert.equal(raw.name, "other/raw-model");
  assert.equal(raw.description, "");
});

test("Code Projects (/v1/code/channels) share projects.mjs storage, filter sessions, and clean blobs/conversations on DELETE", async () => {
  // 空名称必须 400
  const invalid = await request(service, "/v1/code/channels", {
    host: "claude.ai",
    body: { name: "   " },
  });
  assert.equal(invalid.status, 400);

  // 通过 /v1/code/channels 创建项目，同时在 /api/organizations/:org/projects/:id 可见
  const created = await request(service, "/v1/code/channels", {
    host: "claude.ai",
    body: { name: "Code Space", topic: "Workspace notes", icon: "Folder", color: "blue" },
  });
  assert.equal(created.status, 201);
  const channelId = created.json.channel.id;
  assert.equal(created.json.channel.name, "Code Space");
  assert.equal(created.json.channel.icon, "Folder");
  assert.equal(created.json.channel.color, "blue");

  const projectView = await request(service, `/api/organizations/local/projects/${channelId}`, { host: "claude.ai" });
  assert.equal(projectView.status, 200);
  assert.equal(projectView.json.name, "Code Space");
  assert.equal(projectView.json.description, "Workspace notes");

  // 挂一份知识文档和一条会话（经 chat_project_id），并在 /v1/code/sessions?chat_project_id= 下可见
  const docRes = await request(service, `/api/organizations/local/projects/${channelId}/docs`, {
    host: "claude.ai",
    body: { file_name: "spec.md", content: "Project spec body" },
  });
  assert.equal(docRes.status, 201);
  const blobDir = path.join(root, "project-files");
  assert.ok(fs.readdirSync(blobDir).length >= 1);

  const convRes = await request(service, "/api/organizations/local/chat_conversations", {
    host: "claude.ai",
    body: { name: "Channel Task", chat_project_id: channelId },
  });
  assert.equal(convRes.status, 201);
  assert.equal(convRes.json.project_uuid, channelId);
  assert.equal(convRes.json.chat_project_id, channelId);

  const sessions = await request(service, `/v1/code/sessions?chat_project_id=${channelId}`, { host: "claude.ai" });
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.sessions.length, 1);
  assert.equal(sessions.json.sessions[0].id, convRes.json.uuid);

  // 归档 / 取消归档
  const archived = await request(service, `/v1/code/channels/${channelId}/archive`, { host: "claude.ai", body: {} });
  assert.equal(archived.status, 200);
  assert.equal(archived.json.channel.archived, true);
  const unarchived = await request(service, `/v1/code/channels/${channelId}/unarchive`, { host: "claude.ai", body: {} });
  assert.equal(unarchived.status, 200);
  assert.equal(unarchived.json.channel.archived, false);

  // 删除 channel 必须走 deleteProject，清理知识库 blob 与关联会话
  const deleted = await request(service, `/v1/code/channels/${channelId}`, { host: "claude.ai", method: "DELETE" });
  assert.equal(deleted.status, 204);

  const afterSessions = await request(service, `/v1/code/sessions?chat_project_id=${channelId}`, { host: "claude.ai" });
  assert.equal(afterSessions.json.sessions.length, 0);
  assert.equal(
    (await request(service, `/api/organizations/local/projects/${channelId}`, { host: "claude.ai" })).status,
    404,
  );
  assert.equal(fs.readdirSync(blobDir).length, 0);
});

test("Artifacts proxy enforces MCP origin/subdomain auth, raw preview isolation, and serves viewer shell", async () => {
  // 内容子域调 MCP -> 404
  const fromContentHost = await request(service, "/api/artifacts/mcp", {
    host: "demo.claudeusercontent.com",
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  assert.equal(fromContentHost.status, 404);

  // 外部浏览器 Origin 调 MCP -> 403
  const fromForeignOrigin = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://evil.example" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  assert.equal(fromForeignOrigin.status, 403);

  // 主站同源调 MCP -> 200 创建 + 发布作品
  const created = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_from_type", arguments: { type_slug: "design", title: "Local Card" } },
    },
  });
  assert.equal(created.status, 200);
  const { slug } = JSON.parse(created.json.result.content[0].text);

  await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "publish_version",
        arguments: { slug, files: [{ path: "project/index.html", content: "<!doctype html><h1>Card</h1>" }] },
      },
    },
  });

  // user_artifacts & count 反映本地作品
  const count = await request(service, "/api/organizations/local/user_artifacts/count", { host: "claude.ai" });
  assert.equal(count.status, 200);
  assert.ok(count.json.count >= 1);

  // raw 预览在主站必须 404，在内容子域返回 200 + sandbox CSP
  const rawMain = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: "claude.ai" });
  assert.equal(rawMain.status, 404);
  const rawSub = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: `${slug}.claudeusercontent.com` });
  assert.equal(rawSub.status, 200);
  assert.match(rawSub.headers["content-security-policy"], /^sandbox;/);

  // 查看器外壳注入 data-frame-uuid 与 data-frame-uchost
  const viewer = await request(service, `/code/artifact/${slug}?product=viewer`, { host: "claude.ai" });
  assert.equal(viewer.status, 200);
  assert.match(viewer.bytes.toString("utf8"), new RegExp(`data-frame-uuid="${slug}"`));
  assert.match(viewer.bytes.toString("utf8"), new RegExp(`data-frame-uchost="${slug}\\.claudeusercontent\\.com"`));
});

test("managed proxy serves Design System endpoints, org code_artifacts, and /v1/design stubs", async () => {
  const DS_SLUG = "23336be2-ea67-47fa-abc1-ead8c645a326";

  // 1. 通过官方 Design System 类型 slug 创建并查询实例列表与组织默认
  const created = await request(service, `/api/frame/types/${DS_SLUG}/create?org=local`, {
    host: "claude.ai",
    body: { title: "Managed Brand System" },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.type_slug, DS_SLUG);
  const dsId = created.json.id;

  const setDefault = await request(service, `/api/frame/types/${DS_SLUG}/default/org?org=local`, {
    host: "claude.ai",
    method: "PUT",
    body: { artifact_slug: dsId },
  });
  assert.equal(setDefault.status, 200);
  assert.equal(setDefault.json.default, dsId);

  const defaults = await request(service, "/api/frame/types/defaults?org=local", { host: "claude.ai" });
  assert.equal(defaults.status, 200);
  assert.equal(defaults.json.can_set, true);
  assert.ok(defaults.json.defaults.some((entry) => entry.artifact.slug === dsId && entry.type.slug === DS_SLUG));

  const instances = await request(service, `/api/frame/types/${DS_SLUG}/instances?org=local`, { host: "claude.ai" });
  assert.equal(instances.status, 200);
  assert.equal(instances.json.default, dsId);
  assert.ok(instances.json.instances.some((row) => row.slug === dsId && row.is_default === true));

  // 2. 管理页 /api/organizations/:org/code_artifacts 返回设计系统并支持删除
  const codeArtifacts = await request(service, `/api/organizations/local/code_artifacts?type=${DS_SLUG}`, { host: "claude.ai" });
  assert.equal(codeArtifacts.status, 200);
  assert.ok(codeArtifacts.json.data.some((row) => row.slug === dsId && row.id === `cart_${dsId}`));

  // 3. /v1/design/* 兼容桩在 claude.ai 与 api.anthropic.com 上均返回有效响应
  for (const host of ["claude.ai", "api.anthropic.com"]) {
    const gate = await request(service, "/v1/design/move-gate", { host });
    assert.equal(gate.status, 200);
    assert.equal(gate.json.gate, "not_offered");
    const projects = await request(service, "/v1/design/projects?filter=mine&page_size=1", { host });
    assert.equal(projects.status, 200);
    assert.deepEqual(projects.json.projects, []);
  }

  // 清理测试设计系统
  const del = await request(service, `/api/organizations/local/code_artifacts/cart_${dsId}`, {
    host: "claude.ai",
    method: "DELETE",
  });
  assert.equal(del.status, 200);
  assert.equal(del.json.ok, true);
});

test("Remote Control bridge enables opt-in mobile server, exposes pairing info, and routes Desktop bridge APIs", async () => {
  // 默认实例未开启 CLAUDE_LOCAL_REMOTE_CONTROL：/__codex_claude_local/remote 回 enabled: false
  const disabled = await request(service, "/__codex_claude_local/remote");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);

  // 开启 CLAUDE_LOCAL_REMOTE_CONTROL=1 启动独立受管实例
  const remoteInst = await start({
    CLAUDE_LOCAL_REMOTE_CONTROL: "1",
    CLAUDE_LOCAL_REMOTE_PORT: "0",
    CLAUDE_LOCAL_REMOTE_POLL_MS: "300",
    CLAUDE_LOCAL_STATE_FILE: path.join(root, "state-remote.json"),
  });
  try {
    // 开启后 bootstrap 与 desktop/features 自动放开 Remote Control 与 Cowork Dispatch 开关
    const boot = await request(remoteInst, "/api/bootstrap", { host: "claude.ai" });
    assert.equal(boot.status, 200);
    const featNames = boot.json.current_user_access.features.map((f) => f.feature);
    assert.ok(featNames.includes("claude_code_remote_control"));
    assert.ok(featNames.includes("cowork_remote_control"));
    const desktopFeats = await request(remoteInst, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(desktopFeats.status, 200);
    assert.equal(desktopFeats.json.features["2216414644"]?.value, true);
    assert.equal(desktopFeats.json.features["939257113"]?.value, true);

    // /__codex_claude_local/remote 返回配对码和本地端口
    const info = await request(remoteInst, "/__codex_claude_local/remote");
    assert.equal(info.status, 200);
    assert.equal(info.json.enabled, true);
    assert.ok(info.json.port > 0);
    assert.ok(info.json.pairCode);

    // Desktop 走 api.anthropic.com 注册环境
    const reg = await request(remoteInst, "/v1/environments/bridge", {
      host: "api.anthropic.com",
      body: { machine_name: "Test-Mac", directory: "/tmp/demo" },
    });
    assert.equal(reg.status, 200);
    const envId = reg.json.environment_id;
    assert.match(envId, /^env_[0-9a-f]+$/);

    // 手机通过配对码登录并在该环境发起任务，Desktop 经 api.anthropic.com work/poll 收到任务
    const mobilePort = info.json.port;
    const pairRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ code: info.json.pairCode });
      const req = http.request({
        hostname: "127.0.0.1",
        port: mobilePort,
        path: "/api/remote/pair",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, cookie: res.headers["set-cookie"][0].split(";")[0] }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(pairRes.status, 200);

    const pollP = request(remoteInst, `/v1/environments/${envId}/work/poll`, { host: "api.anthropic.com" });
    const createRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ environmentId: envId, title: "Mobile Task", prompt: "hello desktop" });
      const req = http.request({
        hostname: "127.0.0.1",
        port: mobilePort,
        path: "/api/remote/sessions",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), cookie: pairRes.cookie },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(createRes.status, 201);

    const polled = await pollP;
    assert.equal(polled.status, 200);
    assert.equal(polled.json.data.id, createRes.json.session.id);
  } finally {
    await stop(remoteInst);
  }
});

test("managed desktop features unlock Quick Write, Watch Record, Simulator, ArtifactApps, BuiltinBrowser, and SideSessions", async () => {
  const inst = await start({
    CLAUDE_LOCAL_GATEWAY_MODEL: "provider/custom-model",
    CLAUDE_LOCAL_COMPUTER_USE: "1",
    CLAUDE_LOCAL_WATCH_RECORD: "1",
    CLAUDE_LOCAL_QUICK_WRITE: "1",
    CLAUDE_LOCAL_SIMULATOR: "1",
    CLAUDE_LOCAL_ARTIFACT_APPS: "1",
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
    CLAUDE_LOCAL_SIDE_SESSIONS: "1",
  });
  try {
    const res = await request(inst, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(res.status, 200);
    const f = res.json.features;
    // Watch & Record + mic narration
    assert.equal(f["1291166712"].value.enabled, true);
    assert.equal(f["1291166712"].value.watchRecordEnabled, true);
    assert.equal(f["1291166712"].value.watchRecordOutputMode, "trajectory");
    assert.equal(f["2661075028"].value, true);
    // Quick Write (sableOtter): model with "/" falls back to regex-valid model name + hushedHeron
    assert.equal(f["982984741"].value.enabled, true);
    assert.match(f["982984741"].value.model, /^[a-z0-9.-]{1,64}$/);
    assert.equal(f["1366886390"].value, true);
    // Simulator (iOS + Android + logs/clipboard/editor)
    for (const id of ["3577536076", "1403324732", "3608536666", "2852146080", "1110694084", "3892734450", "596004596"]) {
      assert.equal(f[id].value, true, `simulator flag ${id} should be on`);
    }
    // ArtifactApps tiers 1-3
    for (const id of ["2701212339", "3983690295", "3574866070"]) {
      assert.equal(f[id].value, true, `artifactApps flag ${id} should be on`);
    }
    // Built-in browser & Cowork browser
    for (const id of [
      "17519066", "82412199", "519660009", "1310399734", "1856403889",
      "3990395613", "3424452980", "1951152674", "373905672", "545063559",
    ]) {
      assert.equal(f[id]?.value, true, `builtinBrowser flag ${id} should be on`);
    }
    // Side sessions
    assert.equal(f["2371478310"].value, true);
    assert.equal(f["134538538"].value, true);
  } finally {
    await stop(inst);
  }
});

test("builtinBrowser unlocks web flag, cowork_settings, site blocklist check, disables claude-in-chrome, and proxies plain HTTP (#71)", async () => {
  const upstreamSeen = [];
  const upstreamProxy = http.createServer((req, res) => {
    upstreamSeen.push({ method: req.method, url: req.url, host: req.headers.host, hop: req.headers["x-hop"] });
    if (req.url === "http://example.test/broken") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": 100 });
      res.write("partial");
      return setTimeout(() => res.destroy(), 50);
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("plain-http-proxied");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");

  // 官方匿名安全检查接口的替身：记录请求，按网址给出不同结果。
  const siteChecks = [];
  const siteCheck = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { url: address, ...levels } = JSON.parse(Buffer.concat(chunks));
    siteChecks.push({ path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie, address, levels });
    if (address.includes("down.test")) return res.writeHead(503).end("{}");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(address.includes("odd.test") ? {} : { category: address.includes("blocked.test") ? "category2" : "category0", org_policy: null }));
  });
  siteCheck.listen(0, "127.0.0.1");
  await once(siteCheck, "listening");

  const inst = await start({
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
    CLAUDE_LOCAL_UPSTREAM_MAP: JSON.stringify({ "releases.claude.com": `http://127.0.0.1:${siteCheck.address().port}` }),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  // 同时验证录制模板里 4112513247=false 与 blocked_by_org_tier 会被覆盖。
  const tplDir = path.join(root, "builtin-browser-template");
  fs.cpSync(path.join(root, "runtime"), tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(tplDir, "mock", "bootstrap.json"), JSON.stringify({
    org_growthbook: { hashing_algorithm: "djb2", features: { "4112513247": { defaultValue: false } } },
    current_user_access: {
      features: [
        { feature: "cowork_browser_pane", status: "blocked_by_org_tier" },
        { feature: "claude_browser_extension", status: "available" },
      ],
    },
  }));
  const tplInst = await start({
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    // 开关关闭时这些接口和以前一样返回空对象，不会向外查询网址。
    for (const pathname of ["/api/organizations/local/cowork_settings", "/api/web/domain_info/browser_extension?domain=example.com"]) {
      const off = await request(service, pathname, { host: "claude.ai" });
      assert.equal(off.status, 200);
      assert.deepEqual(off.json, {});
    }

    // 托管模式与录制模板模式均放行 web 开关、cowork_browser_pane、cowork_settings 并停用 claude-in-chrome。
    for (const [label, target] of [["managed", inst], ["template", tplInst]]) {
      const boot = await request(target, "/edge-api/bootstrap", { host: "claude.ai" });
      assert.equal(boot.status, 200, label);
      assert.deepEqual(boot.json.org_growthbook.features["4112513247"], { defaultValue: true }, `${label} web flag 4112513247`);
      const byName = new Map(boot.json.current_user_access.features.map((item) => [item.feature, item.status]));
      assert.equal(byName.get("cowork_browser_pane"), "available", `${label} cowork_browser_pane`);
      assert.equal(byName.get("claude_browser_extension"), "blocked_by_entitlement", `${label} claude_browser_extension`);

      const access = await request(target, "/api/bootstrap/local/current_user_access", { host: "claude.ai" });
      assert.equal(access.status, 200, label);
      const accessMap = new Map(access.json.features.map((item) => [item.feature, item.status]));
      assert.equal(accessMap.get("cowork_browser_pane"), "available", `${label} access cowork_browser_pane`);
      assert.equal(accessMap.get("claude_browser_extension"), "blocked_by_entitlement", `${label} access claude_browser_extension`);

      const settings = await request(target, "/api/organizations/local/cowork_settings", { host: "claude.ai" });
      assert.equal(settings.status, 200, label);
      assert.equal(settings.json.browser_pane_enabled, true, `${label} cowork_settings`);
    }

    // 外站安全检查：转发到官方匿名接口，结果原样采用；不带凭据、不带网址里的账号和锚点。
    const check = (address) => request(inst, "/api/web/url_hash_check/browser_extension", {
      host: "claude.ai", extraHeaders: { authorization: "Bearer local-token", cookie: "sessionKey=local" },
      body: { url: address, max_supported_category: 4, max_policy_tier: 1 },
    });
    const safe = await check("https://user:secret@www.baidu.com/s?wd=test#part");
    assert.equal(safe.status, 200);
    assert.deepEqual(safe.json, { domain: "www.baidu.com", category: "category0", org_policy: null });
    assert.deepEqual(siteChecks, [{
      path: "/api/web/url_hash_check/browser_extension?anonymous=1",
      authorization: undefined, cookie: undefined, address: "https://www.baidu.com/s?wd=test",
      levels: { max_supported_category: 4, max_policy_tier: 1 },
    }]);
    assert.equal((await check("https://blocked.test/")).json.category, "category2");
    const byDomain = await request(inst, "/api/web/domain_info/browser_extension?domain=blocked.test&max_supported_category=4&max_policy_tier=1", { host: "claude.ai" });
    assert.deepEqual(byDomain.json, { domain: "blocked.test", category: "category2", org_policy: null });
    assert.deepEqual(siteChecks.at(-1).levels, { max_supported_category: 4, max_policy_tier: 1 });
    // 查不到分类时必须报错，不能当成安全网站。
    for (const address of ["https://down.test/", "https://odd.test/"]) {
      const failed = await check(address);
      assert.equal(failed.status, 502, address);
      assert.equal("category" in failed.json, false, address);
    }
    assert.equal((await check("not a url")).status, 400);

    // 外层代理的明文 HTTP 转发：非本机、非 claude 域的绝对 URL 经代理放行；本机与 claude 域仍要求网关鉴权。
    const rawHttp = (reqPath, hostHeader, extra = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: inst.port,
        path: reqPath,
        method: "GET",
        headers: { host: hostHeader, ...extra },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end();
    });

    const proxied = await rawHttp("http://user:secret@example.test/hello?a=1#part", "example.test", { connection: "close, x-hop", "x-hop": "1" });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.text, "plain-http-proxied");
    assert.deepEqual(upstreamSeen, [{ method: "GET", url: "http://example.test/hello?a=1", host: "example.test", hop: undefined }]);

    // 对方中途断开时只能断开，不能往网页内容里补写错误文字。
    await assert.rejects(rawHttp("http://example.test/broken", "example.test"));

    for (const host of ["127.0.0.1", "localhost.", "a.localhost.", "[::ffff:127.0.0.1]", "claude.ai."]) {
      assert.notEqual((await rawHttp(`http://${host}/v1/models`, host)).text, "plain-http-proxied", host);
    }
    const blockedLoopback = await rawHttp("http://127.0.0.1/v1/models", "127.0.0.1");
    assert.equal(blockedLoopback.status, 403);
    const blockedClaude = await rawHttp("http://claude.ai/api/bootstrap", "claude.ai");
    assert.equal(blockedClaude.status, 403);
  } finally {
    await stop(tplInst);
    await stop(inst);
    for (const server of [upstreamProxy, siteCheck]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("Artifacts Design top-level /code/artifact/<uuid> opens viewer shell and supports local download (#3941)", async () => {
  const created = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 3941,
      method: "tools/call",
      params: { name: "create_from_type", arguments: { type_slug: "design", title: "Landing Page" } },
    },
  });
  assert.equal(created.status, 200);
  const { slug, download_url } = JSON.parse(created.json.result.content[0].text);
  assert.equal(download_url, `https://claude.ai/__claude_local/artifacts/${slug}/download`);

  await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 3942,
      method: "tools/call",
      params: {
        name: "publish_version",
        arguments: {
          slug,
          files: [
            { path: "project/canvas.json", content: JSON.stringify({ title: "Landing Page", order: ["Artboard-1.dc.html"] }) },
            { path: "project/Artboard-1.dc.html", content: "<!doctype html><h1>Design Preview</h1>" },
          ],
        },
      },
    },
  });

  // 顶层 WebContentsView / 侧栏 Design 直接打开 /code/artifact/<uuid>（无 product=viewer、非 iframe、带 ?surface=code 或 vanity 前缀）
  for (const pathname of [
    `/code/artifact/${slug}`,
    `/code/artifact/${slug}/`,
    `/code/artifact/${slug}?surface=code`,
    `/code/artifact/landing-page-${slug}?org=local`,
  ]) {
    const view = await request(service, pathname, {
      host: "claude.ai",
      extraHeaders: { "sec-fetch-dest": "document" },
    });
    assert.equal(view.status, 200, pathname);
    assert.match(view.bytes.toString("utf8"), new RegExp(`data-frame-uuid="${slug}"`), pathname);
    assert.match(view.bytes.toString("utf8"), new RegExp(`data-frame-uchost="${slug}\\.claudeusercontent\\.com"`), pathname);
  }

  // frame-shell 请求 /i18n/frame-shell/* 不因本地词表未命中而崩掉连接
  const shellI18n = await request(service, "/i18n/frame-shell/sign-in-headline.woff2", { host: "claude.ai" });
  assert.ok([200, 404].includes(shellI18n.status), `unexpected status ${shellI18n.status}`);

  // 主站与内容子域均提供本地 ZIP/单文件/HTML 下载（强制 attachment，不影响主站 raw 404 隔离）
  const zipMain = await request(service, `/__claude_local/artifacts/${slug}/download`, { host: "claude.ai" });
  assert.equal(zipMain.status, 200);
  assert.equal(zipMain.headers["content-type"], "application/zip");
  assert.match(zipMain.headers["content-disposition"], /^attachment;/);
  assert.equal(zipMain.bytes.readUInt32LE(0), 0x04034b50);
  assert.ok(zipMain.bytes.includes(Buffer.from("Design Preview")));

  const fileMain = await request(service, `/__claude_local/artifacts/${slug}/download?path=project/Artboard-1.dc.html`, { host: "claude.ai" });
  assert.equal(fileMain.status, 200);
  assert.match(fileMain.bytes.toString("utf8"), /Design Preview/);

  const zipFrameApi = await request(service, `/api/frame/${slug}/download`, { host: "claude.ai" });
  assert.equal(zipFrameApi.status, 200);
  assert.equal(zipFrameApi.headers["content-type"], "application/zip");

  const zipSub = await request(service, `/__claude_local/artifacts/${slug}/download`, { host: `${slug}.claudeusercontent.com` });
  assert.equal(zipSub.status, 200);
  assert.equal(zipSub.headers["content-type"], "application/zip");

  // 主站 raw 仍保持 404 隔离
  const rawMain = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: "claude.ai" });
  assert.equal(rawMain.status, 404);
});

test("Cowork sandbox network egress defaults to package_managers, supports allowlist CRUD, and persists across restarts (#3932)", async () => {
  const stateFile = path.join(root, "egress-state.json");
  const tplDir = path.join(root, "egress-template");
  fs.cpSync(path.join(root, "runtime"), tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "mock", ".codex-plus-template"), "");
  // 模拟录制模板里旧的关闭状态与 null 字段，验证会被实时本地出站设置覆盖。
  fs.writeFileSync(path.join(tplDir, "mock", "bootstrap.json"), JSON.stringify({
    account: {
      settings: {
        enabled_wiggle_egress: null,
        wiggle_egress_allowed_hosts: null,
        wiggle_egress_hosts_template: null,
      },
    },
    current_user_access: {
      features: [],
      code_execution_network_egress_enabled: false,
      code_execution_network_egress_template: "package_managers",
      code_execution_network_egress_settable: "disabled",
    },
  }));

  let inst = await start({
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    // 1. 默认开启 package_managers，覆盖录制模板里的 false / null
    const boot1 = await request(inst, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(boot1.status, 200);
    assert.equal(boot1.json.account.settings.enabled_wiggle_egress, true);
    assert.equal(boot1.json.account.settings.wiggle_egress_hosts_template, "package_managers");
    assert.deepEqual(boot1.json.account.settings.wiggle_egress_allowed_hosts, []);
    assert.equal(boot1.json.organization.settings.enabled_wiggle_egress, true);
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_enabled, true);
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_template, "package_managers");
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_settable, "switch");

    const hosts1 = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.equal(hosts1.status, 200);
    assert.ok(hosts1.json.allowed_hosts.includes("registry.npmjs.org"));
    assert.ok(hosts1.json.allowed_hosts.includes("pypi.org"));

    // 2. 通过 PATCH /api/account/settings 的 delta 添加自定义域名（含协议前缀规范化、拒绝 *.. 非法格式、支持 gzip）
    const addRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      extraHeaders: { "content-encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        wiggle_egress_allowed_hosts_delta: { add: ["fuyao.aicubes.cn", "https://npm.internal.test/pkg", "*..bad.example"] },
      })),
    });
    assert.equal(addRes.status, 200);
    assert.deepEqual(addRes.json.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn", "npm.internal.test"]);

    const hosts2 = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.ok(hosts2.json.allowed_hosts.includes("fuyao.aicubes.cn"));
    assert.ok(hosts2.json.allowed_hosts.includes("npm.internal.test"));
    assert.ok(hosts2.json.allowed_hosts.includes("registry.npmjs.org"));

    // 3. 删除单个域名、切换 full_egress / custom 模板
    const removeRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_allowed_hosts_delta: { remove: ["npm.internal.test"] } },
    });
    assert.equal(removeRes.status, 200);
    assert.deepEqual(removeRes.json.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn"]);

    const fullRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_hosts_template: "full_egress" },
    });
    assert.equal(fullRes.status, 200);
    const hostsFull = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsFull.json.allowed_hosts, ["*"]);
    const accessFull = await request(inst, "/api/bootstrap/local/current_user_access", { host: "claude.ai" });
    assert.equal(accessFull.json.code_execution_network_egress_enabled, true);
    assert.equal(accessFull.json.code_execution_network_egress_template, "full_egress");

    const customRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_hosts_template: "custom" },
    });
    assert.equal(customRes.status, 200);
    const hostsCustom = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsCustom.json.allowed_hosts, ["fuyao.aicubes.cn"]);

    // 4. PUT /api/organizations/:org 带顶层 name/uuid + settings 时仅应用 settings、不污染 ACCOUNT.settings，且绝不回写 Set-Cookie
    const orgDisable = await request(inst, "/api/organizations/local", {
      host: "claude.ai",
      method: "PUT",
      body: { name: "Local", uuid: "org-temp-id", settings: { enabled_wiggle_egress: false } },
    });
    assert.equal(orgDisable.status, 200);
    assert.equal(orgDisable.headers["set-cookie"], undefined);
    assert.equal(orgDisable.json.settings.enabled_wiggle_egress, false);
    const acctSettingsAfterOrgPut = await request(inst, "/api/account/settings", { host: "claude.ai" });
    assert.equal(acctSettingsAfterOrgPut.status, 200);
    assert.equal(Object.hasOwn(acctSettingsAfterOrgPut.json, "name"), false);
    assert.equal(Object.hasOwn(acctSettingsAfterOrgPut.json, "uuid"), false);
    const hostsOff = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsOff.json.allowed_hosts, []);

    // 恢复为开启 + package_managers + fuyao.aicubes.cn，并校验非法 JSON 不破坏持久化状态
    await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { enabled_wiggle_egress: true, wiggle_egress_hosts_template: "package_managers" },
    });
    const badPatch = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: "{not-json",
    });
    assert.equal(badPatch.status, 400);
  } finally {
    await stop(inst);
  }

  // 5. 重启代理后，白名单域名与模板设置从 stateFile 恢复
  inst = await start({
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    const bootAfter = await request(inst, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(bootAfter.status, 200);
    assert.equal(bootAfter.json.account.settings.enabled_wiggle_egress, true);
    assert.equal(bootAfter.json.account.settings.wiggle_egress_hosts_template, "package_managers");
    assert.deepEqual(bootAfter.json.account.settings.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn"]);
    const hostsAfter = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.ok(hostsAfter.json.allowed_hosts.includes("fuyao.aicubes.cn"));
    assert.ok(hostsAfter.json.allowed_hosts.includes("registry.npmjs.org"));
  } finally {
    await stop(inst);
  }
});
