// Remote Control Bridge + CCR v2 会话总线 + 手机 Web / PWA 遥控端。
//
// 电脑侧（Claude Desktop 6.x / Claude Code CLI）：
//   1. POST /v1/environments/bridge 注册机器与目录，GET /v1/environments/:id/work/poll 长轮询领任务
//   2. POST /v1/code/sessions/:id/bridge 或 worker/register 建立 CCR v2 会话
//   3. GET  /v1/code/sessions/:id/worker/events/stream 收取手机发来的消息与权限审批（control_response）
//   4. POST /v1/code/sessions/:id/worker/events 回传流式回复、工具调用与权限申请（can_use_tool）
//
// 手机侧（浏览器 / PWA）：
//   - 通过一次性配对码或强随机 Token 鉴权（HttpOnly Cookie / Bearer），默认仅监听 127.0.0.1，
//     按需通过 CLAUDE_LOCAL_REMOTE_HOST=0.0.0.0 或 Tailscale / Cloudflare Tunnel 接入。
//   - 永不自动放行工具权限：所有 can_use_tool 请求在手机端完整展示命令后等待人工确认。

import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_POLL_TIMEOUT_MS = 12_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const SESSION_ID_RE = /^(?:session_|cse_)[A-Za-z0-9]{1,64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

function nowIso() {
  return new Date().toISOString();
}

function randomHex(bytes = 12) {
  return crypto.randomBytes(bytes).toString("hex");
}

function mintLocalJwt(subject, expiresInSec = 86400) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    sub: subject,
    iat: now,
    exp: now + expiresInSec,
    iss: "claude-local-bridge",
  })).toString("base64url");
  const sig = crypto.randomBytes(16).toString("base64url");
  return `sk-ant-si-${header}.${payload}.${sig}`;
}

function encodeWorkSecret({ sessionIngressToken, apiBaseUrl, useCodeSessions = true }) {
  return Buffer.from(JSON.stringify({
    version: 1,
    session_ingress_token: sessionIngressToken,
    api_base_url: apiBaseUrl,
    use_code_sessions: useCodeSessions,
  }), "utf8").toString("base64url");
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const map = new Map();
  if (typeof header !== "string") return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, decodeURIComponent(val));
  }
  return map;
}

function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    };
    req.on("data", (chunk) => {
      if (size < MAX_BODY_BYTES) {
        chunks.push(chunk);
        size += chunk.length;
      }
    });
    req.on("end", finish);
    req.on("error", finish);
  });
}

function parseJson(buffer) {
  try {
    const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function sendJson(res, value, status = 200, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, html, status = 200) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

/** 归一化 worker 回传的单条事件，提取文本、工具调用和权限审批请求。 */
function extractWorkerItem(raw) {
  const payload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
  if (!payload || typeof payload !== "object") return null;
  const type = String(payload.type || raw?.event_type || "event");
  const id = String(raw?.event_id || payload.uuid || `evt_${randomHex(8)}`);
  const createdAt = raw?.created_at || nowIso();

  // 权限审批 / 用户对话控制请求（Desktop / CLI -> 手机）
  if (type === "control_request" && payload.request && typeof payload.request === "object") {
    const req = payload.request;
    const requestId = String(payload.request_id || req.request_id || id);
    if (req.subtype === "can_use_tool" || req.subtype === "request_user_dialog") {
      const input = req.input && typeof req.input === "object" ? req.input : {};
      const toolName = String(req.tool_name || req.toolName || req.subtype);
      const rawCommand = typeof input.command === "string"
        ? input.command
        : (typeof req.raw_command === "string" ? req.raw_command : "");
      const description = String(
        req.description ||
        req.action_description ||
        input.description ||
        (rawCommand ? `${toolName}: ${rawCommand}` : toolName),
      );
      return {
        kind: "permission_request",
        id,
        requestId,
        subtype: req.subtype,
        toolName,
        input,
        rawCommand,
        description,
        createdAt,
        raw: payload,
      };
    }
    return { kind: "control_request", id, requestId, subtype: req.subtype || "", createdAt, raw: payload };
  }

  if (type === "control_cancel_request") {
    return {
      kind: "control_cancel",
      id,
      requestId: String(payload.request_id || ""),
      createdAt,
    };
  }

  // 助手消息文本 / 工具块
  if (type === "assistant" && payload.message) {
    const content = Array.isArray(payload.message.content) ? payload.message.content : [];
    const textParts = [];
    const tools = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") textParts.push(block.text);
      else if (block?.type === "tool_use") tools.push({ id: block.id, name: block.name, input: block.input || {} });
    }
    return {
      kind: "assistant",
      id,
      text: textParts.join(""),
      tools,
      createdAt,
    };
  }

  if (type === "stream_event" && payload.event?.type === "content_block_delta" && payload.event.delta?.type === "text_delta") {
    return {
      kind: "delta",
      id,
      text: String(payload.event.delta.text || ""),
      createdAt,
    };
  }

  if (type === "result") {
    return {
      kind: "result",
      id,
      subtype: String(payload.subtype || "success"),
      text: typeof payload.result === "string" ? payload.result : "",
      isError: payload.is_error === true,
      createdAt,
    };
  }

  if (type === "user" && payload.message) {
    const content = payload.message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((b) => b?.type === "text").map((b) => b.text).join("")
        : "";
    if (!text) return null;
    return { kind: "user", id, text, createdAt };
  }

  return { kind: "system", id, eventType: type, createdAt, summary: payload.subtype || type };
}

function detectLanIp() {
  try {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const info of list || []) {
        if (info.family === "IPv4" && !info.internal) return info.address;
      }
    }
  } catch {}
  return "127.0.0.1";
}

function mobilePwaHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="theme-color" content="#141413">
<link rel="manifest" href="/manifest.webmanifest">
<title>ClaudeMom Remote</title>
<style>
:root{color-scheme:dark light;--bg:#141413;--card:#1f1e1c;--line:#33312d;--fg:#f4f1ea;--muted:#a39d93;--accent:#d97757;--ok:#3fb950;--warn:#e3b341;--err:#f85149}
@media(prefers-color-scheme:light){:root{--bg:#faf9f5;--card:#ffffff;--line:#e5e2da;--fg:#1f1e1d;--muted:#6e6a63}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
body{display:flex;flex-direction:column;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}
header{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--line);background:var(--card)}
header h1{margin:0;font-size:16px;font-weight:600}
.badge{font-size:12px;padding:2px 8px;border-radius:99px;background:var(--line);color:var(--fg)}
.badge.ok{background:color-mix(in srgb,var(--ok) 20%,transparent);color:var(--ok)}
.badge.warn{background:color-mix(in srgb,var(--warn) 22%,transparent);color:var(--warn)}
main{flex:1;overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px}
.row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
button{border:0;border-radius:10px;padding:9px 14px;font:inherit;font-weight:600;cursor:pointer;background:var(--accent);color:#fff}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
button.ok{background:var(--ok);color:#0b1a0e}
button.err{background:var(--err);color:#fff}
input,textarea,select{width:100%;border:1px solid var(--line);border-radius:10px;padding:10px 12px;font:inherit;background:var(--bg);color:var(--fg)}
.msg{padding:10px 12px;border-radius:12px;white-space:pre-wrap;word-break:break-word;max-width:92%}
.msg.user{align-self:flex-end;background:var(--accent);color:#fff}
.msg.assistant{align-self:flex-start;background:var(--card);border:1px solid var(--line)}
.msg.system{align-self:center;font-size:12px;color:var(--muted)}
.perm{border:1.5px solid var(--warn);background:color-mix(in srgb,var(--warn) 10%,var(--card));border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px}
.perm pre{margin:0;padding:8px;border-radius:8px;background:var(--bg);overflow:auto;font-size:12px;max-height:180px}
.composer{display:flex;gap:8px;padding:10px 14px;border-top:1px solid var(--line);background:var(--card)}
.composer textarea{resize:none;min-height:42px;max-height:120px}
.muted{color:var(--muted);font-size:13px}
.hidden{display:none!important}
</style>
</head>
<body>
<header>
  <div class="row">
    <button id="backBtn" class="ghost hidden" style="padding:5px 10px">返回</button>
    <h1 id="pageTitle">ClaudeMom 遥控</h1>
  </div>
  <span id="connBadge" class="badge">未连接</span>
</header>

<main id="pairView" class="hidden">
  <div class="card">
    <h2 style="margin:0 0 6px;font-size:16px">配对这台手机</h2>
    <p class="muted" style="margin:0 0 12px">扫描电脑上的配对二维码，或输入配对码 / Token 连接本地 Claude Desktop。</p>
    <input id="pairInput" placeholder="输入配对码或 Token" autocomplete="off">
    <div style="height:10px"></div>
    <button id="pairBtn" style="width:100%">连接</button>
    <p id="pairErr" class="muted" style="color:var(--err);margin:8px 0 0"></p>
  </div>
</main>

<main id="homeView" class="hidden">
  <div class="card">
    <div class="row">
      <strong>在线电脑 / 工作目录</strong>
      <button id="refreshBtn" class="ghost" style="padding:5px 10px;font-size:13px">刷新</button>
    </div>
    <div id="envList" style="margin-top:10px;display:flex;flex-direction:column;gap:8px"></div>
  </div>
  <div class="card">
    <strong>远程会话</strong>
    <div id="sessionList" style="margin-top:10px;display:flex;flex-direction:column;gap:8px"></div>
  </div>
</main>

<main id="chatView" class="hidden">
  <div id="permArea" style="display:flex;flex-direction:column;gap:8px"></div>
  <div id="msgList" style="display:flex;flex-direction:column;gap:10px"></div>
</main>

<div id="composerBar" class="composer hidden">
  <textarea id="promptInput" rows="1" placeholder="发指令给电脑上的 Claude..."></textarea>
  <button id="sendBtn">发送</button>
  <button id="stopBtn" class="ghost">停止</button>
</div>

<script>
(() => {
  const $ = (id) => document.getElementById(id);
  let activeSession = null;
  let es = null;

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function show(view) {
    $("pairView").classList.toggle("hidden", view !== "pair");
    $("homeView").classList.toggle("hidden", view !== "home");
    $("chatView").classList.toggle("hidden", view !== "chat");
    $("composerBar").classList.toggle("hidden", view !== "chat");
    $("backBtn").classList.toggle("hidden", view !== "chat");
  }

  async function tryAutoPair() {
    const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
    const code = hash.get("pair") || hash.get("token");
    if (code) {
      history.replaceState(null, "", location.pathname);
      await api("/api/remote/pair", { method: "POST", body: JSON.stringify({ code }) });
    }
  }

  async function loadHome() {
    try {
      const data = await api("/api/remote/overview");
      show("home");
      $("pageTitle").textContent = "ClaudeMom 遥控";
      const online = data.environments.filter((e) => e.online);
      $("connBadge").textContent = online.length ? (online.length + " 台在线") : "等待 Desktop";
      $("connBadge").className = "badge " + (online.length ? "ok" : "warn");

      const envEl = $("envList");
      envEl.innerHTML = "";
      if (!data.environments.length) {
        envEl.innerHTML = '<div class="muted">还没有已注册的 Claude Desktop / Code 环境。请在电脑上打开 Remote Control。</div>';
      }
      for (const env of data.environments) {
        const div = document.createElement("div");
        div.className = "row";
        div.style.cssText = "padding:10px;border:1px solid var(--line);border-radius:10px";
        div.innerHTML = '<div><div style="font-weight:600"></div><div class="muted"></div></div>';
        div.querySelector("div > div").textContent = env.machineName || env.id;
        div.querySelector(".muted").textContent = (env.directory || "默认目录") + (env.online ? " · 在线" : " · 离线");
        const btn = document.createElement("button");
        btn.textContent = "新建任务";
        btn.onclick = async () => {
          const title = prompt("任务标题（可选）", "手机远程任务") || "手机远程任务";
          const created = await api("/api/remote/sessions", {
            method: "POST",
            body: JSON.stringify({ environmentId: env.id, title }),
          });
          openSession(created.session.id);
        };
        div.appendChild(btn);
        envEl.appendChild(div);
      }

      const sessEl = $("sessionList");
      sessEl.innerHTML = "";
      if (!data.sessions.length) {
        sessEl.innerHTML = '<div class="muted">暂无会话</div>';
      }
      for (const s of data.sessions) {
        const div = document.createElement("div");
        div.className = "row";
        div.style.cssText = "padding:10px;border:1px solid var(--line);border-radius:10px;cursor:pointer";
        div.innerHTML = '<div><div style="font-weight:600"></div><div class="muted"></div></div><span class="badge"></span>';
        div.querySelector("div > div").textContent = s.title || s.id;
        div.querySelector(".muted").textContent = s.id;
        const b = div.querySelector(".badge");
        b.textContent = s.pendingPermissions > 0 ? ("待审批 " + s.pendingPermissions) : s.status;
        if (s.pendingPermissions > 0) b.className = "badge warn";
        div.onclick = () => openSession(s.id);
        sessEl.appendChild(div);
      }
    } catch {
      show("pair");
      $("connBadge").textContent = "需配对";
      $("connBadge").className = "badge";
    }
  }

  function renderSession(s) {
    $("pageTitle").textContent = s.title || s.id;
    $("connBadge").textContent = s.status || "idle";
    $("connBadge").className = "badge " + (s.status === "running" ? "ok" : "warn");

    const permArea = $("permArea");
    permArea.innerHTML = "";
    for (const p of (s.pendingPermissions || [])) {
      const box = document.createElement("div");
      box.className = "perm";
      const header = document.createElement("strong");
      header.textContent = "权限审批：" + p.toolName;
      const desc = document.createElement("div");
      desc.className = "muted";
      desc.textContent = p.description || "";
      const pre = document.createElement("pre");
      pre.textContent = p.rawCommand || JSON.stringify(p.input || {}, null, 2);
      const actions = document.createElement("div");
      actions.className = "row";
      const allowBtn = document.createElement("button");
      allowBtn.className = "ok";
      allowBtn.textContent = "允许执行";
      allowBtn.onclick = () => decidePerm(s.id, p.requestId, "allow", p.input);
      const denyBtn = document.createElement("button");
      denyBtn.className = "err";
      denyBtn.textContent = "拒绝";
      denyBtn.onclick = () => decidePerm(s.id, p.requestId, "deny");
      actions.append(allowBtn, denyBtn);
      box.append(header, desc, pre, actions);
      permArea.appendChild(box);
    }

    const msgList = $("msgList");
    msgList.innerHTML = "";
    for (const item of (s.timeline || [])) {
      if (item.kind === "user" || item.kind === "assistant" || item.kind === "result") {
        const div = document.createElement("div");
        div.className = "msg " + (item.kind === "user" ? "user" : "assistant");
        div.textContent = item.text || (item.tools?.length ? ("[调用工具: " + item.tools.map((t) => t.name).join(", ") + "]") : "");
        if (div.textContent) msgList.appendChild(div);
      }
    }
    $("chatView").scrollTop = $("chatView").scrollHeight;
  }

  async function decidePerm(sessionId, requestId, behavior, updatedInput) {
    await api("/api/remote/sessions/" + encodeURIComponent(sessionId) + "/permissions/" + encodeURIComponent(requestId), {
      method: "POST",
      body: JSON.stringify({ behavior, updatedInput }),
    });
  }

  async function openSession(id) {
    if (es) { es.close(); es = null; }
    activeSession = id;
    show("chat");
    const data = await api("/api/remote/sessions/" + encodeURIComponent(id));
    renderSession(data.session);
    es = new EventSource("/api/remote/sessions/" + encodeURIComponent(id) + "/stream");
    es.addEventListener("snapshot", (ev) => {
      try { renderSession(JSON.parse(ev.data)); } catch {}
    });
  }

  $("backBtn").onclick = () => {
    if (es) { es.close(); es = null; }
    activeSession = null;
    loadHome();
  };
  $("refreshBtn").onclick = loadHome;
  $("pairBtn").onclick = async () => {
    $("pairErr").textContent = "";
    try {
      await api("/api/remote/pair", { method: "POST", body: JSON.stringify({ code: $("pairInput").value.trim() }) });
      await loadHome();
    } catch (e) {
      $("pairErr").textContent = "配对失败：" + e.message;
    }
  };
  $("sendBtn").onclick = async () => {
    const text = $("promptInput").value.trim();
    if (!text || !activeSession) return;
    $("promptInput").value = "";
    await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/messages", {
      method: "POST",
      body: JSON.stringify({ text }),
    });
  };
  $("stopBtn").onclick = async () => {
    if (!activeSession) return;
    await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/interrupt", { method: "POST", body: "{}" });
  };

  tryAutoPair().catch(() => {}).finally(loadHome);
})();
</script>
</body>
</html>`;
}

/**
 * 创建本地 Remote Control Bridge + CCR v2 总线 + 手机 Web 遥控服务。
 *
 * @param {object} [options]
 * @param {string} [options.apiBaseUrl]      回填给 Desktop/CLI 的 api_base_url（默认 https://api.anthropic.com）
 * @param {string} [options.accessToken]     强随机访问令牌（默认现生成 256-bit hex）
 * @param {number} [options.pollTimeoutMs]   work/poll 长轮询等待毫秒（默认 12000）
 * @param {number} [options.keepaliveMs]     SSE 保活间隔毫秒（默认 15000）
 * @param {(line: string) => void} [options.log]
 */
export function createRemoteBridge({
  apiBaseUrl = "https://api.anthropic.com",
  accessToken = crypto.randomBytes(32).toString("hex"),
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  log = () => {},
} = {}) {
  const environments = new Map();
  const sessions = new Map();
  const activePairCodes = new Map(); // code -> expiresAtMs

  function mintPairCode(ttlMs = 10 * 60 * 1000) {
    // 清理已过期配对码
    const now = Date.now();
    for (const [k, exp] of activePairCodes) {
      if (exp <= now) activePairCodes.delete(k);
    }
    const code = crypto.randomBytes(12).toString("base64url");
    activePairCodes.set(code, now + ttlMs);
    return code;
  }

  function consumePairCode(code) {
    const key = String(code || "").trim();
    if (!key) return false;
    if (timingSafeEquals(key, accessToken)) return true;
    const exp = activePairCodes.get(key);
    if (!exp || exp <= Date.now()) {
      activePairCodes.delete(key);
      return false;
    }
    activePairCodes.delete(key);
    return true;
  }

  function isAuthorizedMobile(req) {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth.startsWith("Bearer ") && timingSafeEquals(auth.slice(7).trim(), accessToken)) return true;
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get("claude_remote_token");
    if (cookieToken && timingSafeEquals(cookieToken, accessToken)) return true;
    return false;
  }

  function envView(env) {
    return {
      id: env.id,
      machineName: env.machineName,
      directory: env.directory,
      branch: env.branch,
      gitRepoUrl: env.gitRepoUrl,
      maxSessions: env.maxSessions,
      online: env.online,
      registeredAt: env.registeredAt,
      lastSeenAt: env.lastSeenAt,
      queuedWork: env.workQueue.length,
    };
  }

  function sessionSummary(s) {
    return {
      id: s.id,
      session_id: s.id,
      title: s.title,
      environment_id: s.environmentId,
      session_status: s.status,
      status: s.status,
      lifecycle_status: s.status,
      tags: s.tags,
      worker_epoch: s.workerEpoch,
      created_at: s.createdAt,
      updated_at: s.updatedAt,
      pendingPermissions: s.pendingPermissions.size,
    };
  }

  function sessionDetail(s) {
    return {
      ...sessionSummary(s),
      timeline: s.timeline,
      pendingPermissions: [...s.pendingPermissions.values()],
    };
  }

  function writeSse(res, eventName, data, id = null) {
    if (res.writableEnded || res.destroyed) return false;
    let frame = "";
    if (id !== null && id !== undefined) frame += `id: ${id}\n`;
    if (eventName) frame += `event: ${eventName}\n`;
    frame += `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
    try {
      res.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  function notifyMobile(session) {
    const snap = sessionDetail(session);
    for (const res of [...session.mobileStreams]) {
      if (!writeSse(res, "snapshot", snap)) session.mobileStreams.delete(res);
    }
  }

  function ensureEnvironment(id, body = {}) {
    const envId = (typeof id === "string" && SAFE_ID_RE.test(id)) ? id : `env_${randomHex(10)}`;
    const existing = environments.get(envId);
    const now = nowIso();
    if (existing) {
      existing.online = true;
      existing.lastSeenAt = now;
      if (typeof body.machine_name === "string" && body.machine_name) existing.machineName = body.machine_name;
      if (typeof body.directory === "string") existing.directory = body.directory;
      if (typeof body.branch === "string") existing.branch = body.branch;
      if (typeof body.git_repo_url === "string") existing.gitRepoUrl = body.git_repo_url;
      if (Number.isFinite(body.max_sessions)) existing.maxSessions = body.max_sessions;
      if (body.metadata && typeof body.metadata === "object") existing.metadata = body.metadata;
      return existing;
    }
    const env = {
      id: envId,
      secret: `envsec_${randomHex(16)}`,
      machineName: String(body.machine_name || os.hostname() || "Local Mac"),
      directory: typeof body.directory === "string" ? body.directory : "",
      branch: typeof body.branch === "string" ? body.branch : "",
      gitRepoUrl: typeof body.git_repo_url === "string" ? body.git_repo_url : "",
      maxSessions: Number.isFinite(body.max_sessions) ? body.max_sessions : 8,
      metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
      online: true,
      registeredAt: now,
      lastSeenAt: now,
      workQueue: [],
      waiters: new Set(),
    };
    environments.set(envId, env);
    log(`remote-bridge env registered id=${envId} dir=${env.directory || "(none)"}`);
    return env;
  }

  function canonicalSessionId(id) {
    if (typeof id !== "string") return "";
    const m = id.match(/^(?:session_|cse_)([A-Za-z0-9]{1,64})$/);
    return m ? `session_${m[1]}` : "";
  }

  function findSession(id) {
    const key = canonicalSessionId(id);
    return key ? sessions.get(key) || null : null;
  }

  function createSession({ id, title = "Remote session", environmentId = null, tags = [] } = {}) {
    const sessionId = canonicalSessionId(id) || `session_${randomHex(12)}`;
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const now = nowIso();
    const session = {
      id: sessionId,
      title: String(title || "Remote session"),
      environmentId: environmentId || null,
      tags: Array.isArray(tags) ? tags.map(String) : [],
      status: "idle",
      workerEpoch: 0,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      clientEvents: [],
      workerEvents: [],
      timeline: [],
      pendingPermissions: new Map(),
      workerStreams: new Set(),
      mobileStreams: new Set(),
      dispatchedWorkIds: new Set(),
    };
    sessions.set(sessionId, session);
    return session;
  }

  function enqueueWork(envId, session, overrideBaseUrl = apiBaseUrl) {
    const env = environments.get(envId);
    if (!env) return null;
    const workId = `work_${randomHex(10)}`;
    const token = mintLocalJwt(session.id);
    const work = {
      id: workId,
      data: { type: "session", id: session.id },
      secret: encodeWorkSecret({
        sessionIngressToken: token,
        apiBaseUrl: overrideBaseUrl,
        useCodeSessions: true,
      }),
      createdAt: nowIso(),
    };
    session.dispatchedWorkIds.add(workId);
    if (env.waiters.size > 0) {
      const waiter = env.waiters.values().next().value;
      env.waiters.delete(waiter);
      waiter(work);
      return work;
    }
    env.workQueue.push(work);
    return work;
  }

  /** 向 Desktop/CLI 的 CCR v2 worker SSE 流推送一条 client_event。 */
  function pushClientEvent(session, eventType, payload) {
    const seq = session.nextSeq++;
    const envelope = {
      sequence_num: seq,
      event_id: `evt_${randomHex(8)}`,
      event_type: eventType,
      payload,
      created_at: nowIso(),
    };
    session.clientEvents.push(envelope);
    session.updatedAt = envelope.created_at;
    for (const res of [...session.workerStreams]) {
      if (!writeSse(res, "client_event", envelope, seq)) {
        session.workerStreams.delete(res);
      }
    }
    return envelope;
  }

  function sendUserMessage(session, text) {
    const uuid = crypto.randomUUID();
    const payload = {
      type: "user",
      uuid,
      session_id: session.id,
      parent_tool_use_id: null,
      message: { role: "user", content: String(text) },
    };
    session.timeline.push({ kind: "user", id: uuid, text: String(text), createdAt: nowIso() });
    session.status = "running";
    const env = pushClientEvent(session, "user", payload);
    // 若该会话尚未连上活跃 worker（例如 CLI 预创建的空闲会话），立即向对应环境入队 work，
    // 唤醒 Desktop / CLI 的 work/poll 拉起并挂载会话。
    if (session.workerStreams.size === 0 && session.environmentId && environments.has(session.environmentId) && session.dispatchedWorkIds.size === 0) {
      enqueueWork(session.environmentId, session, apiBaseUrl);
    }
    notifyMobile(session);
    return env;
  }

  function sendPermissionDecision(session, requestId, { behavior = "deny", message = "", updatedInput } = {}) {
    const allow = behavior === "allow";
    const pending = session.pendingPermissions.get(requestId);
    session.pendingPermissions.delete(requestId);
    const responseBody = allow
      ? { behavior: "allow", updatedInput: updatedInput ?? pending?.input ?? {} }
      : { behavior: "deny", message: message || "Denied from mobile remote control" };
    const payload = {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: responseBody,
      },
    };
    session.timeline.push({
      kind: "system",
      id: `perm_${randomHex(6)}`,
      text: `${allow ? "已允许" : "已拒绝"}：${pending?.toolName || requestId}`,
      createdAt: nowIso(),
    });
    if (session.pendingPermissions.size === 0 && session.status === "requires_action") {
      session.status = "running";
    }
    const env = pushClientEvent(session, "control_response", payload);
    notifyMobile(session);
    return env;
  }

  function sendInterrupt(session) {
    const payload = {
      type: "control_request",
      request_id: `req_${randomHex(8)}`,
      request: { subtype: "interrupt" },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    return env;
  }

  function ingestWorkerEvents(session, body) {
    const list = Array.isArray(body)
      ? body
      : Array.isArray(body?.events)
        ? body.events
        : body && typeof body === "object"
          ? [body]
          : [];
    for (const raw of list) {
      session.workerEvents.push(raw);
      const item = extractWorkerItem(raw);
      if (!item) continue;
      if (item.kind === "permission_request") {
        session.pendingPermissions.set(item.requestId, item);
        session.status = "requires_action";
        session.timeline.push(item);
      } else if (item.kind === "control_cancel") {
        session.pendingPermissions.delete(item.requestId);
        if (session.pendingPermissions.size === 0 && session.status === "requires_action") {
          session.status = "running";
        }
      } else if (item.kind === "delta") {
        const last = session.timeline[session.timeline.length - 1];
        if (last && last.kind === "assistant" && last.streaming) {
          last.text += item.text;
        } else {
          session.timeline.push({ kind: "assistant", id: item.id, text: item.text, tools: [], streaming: true, createdAt: item.createdAt });
        }
      } else if (item.kind === "assistant") {
        const last = session.timeline[session.timeline.length - 1];
        if (last && last.kind === "assistant" && last.streaming) {
          last.text = item.text || last.text;
          last.tools = item.tools;
          last.streaming = false;
        } else {
          session.timeline.push(item);
        }
      } else if (item.kind === "result") {
        session.status = "idle";
        session.pendingPermissions.clear();
        if (item.text) session.timeline.push(item);
      } else if (item.kind === "user") {
        if (!session.timeline.some((t) => t.kind === "user" && t.id === item.id)) {
          session.timeline.push(item);
        }
      }
    }
    session.updatedAt = nowIso();
    notifyMobile(session);
  }

  // ── Desktop / CLI Bridge & CCR v2 HTTP 处理器 ───────────────
  function handleBridgeApi(req, res, url, effectiveApiBase = apiBaseUrl) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;

    // 1. 环境注册与生命周期：/v1/environments/bridge*
    if (method === "POST" && p === "/v1/environments/bridge") {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const env = ensureEnvironment(body.environment_id, body);
        sendJson(res, { environment_id: env.id, environment_secret: env.secret });
      });
      return true;
    }

    const envDelete = p.match(/^\/v1\/environments\/bridge\/([A-Za-z0-9_-]{1,256})$/);
    if (envDelete && method === "DELETE") {
      const env = environments.get(envDelete[1]);
      if (env) {
        env.online = false;
        for (const waiter of env.waiters) waiter(null);
        env.waiters.clear();
        environments.delete(env.id);
      }
      sendJson(res, { ok: true });
      return true;
    }

    const envOffline = p.match(/^\/v1\/environments\/bridge\/([A-Za-z0-9_-]{1,256})\/offline$/);
    if (envOffline && method === "POST") {
      readRawBody(req).then(() => {
        const env = environments.get(envOffline[1]);
        if (env) {
          env.online = false;
          for (const waiter of env.waiters) waiter(null);
          env.waiters.clear();
        }
        sendJson(res, { ok: true });
      });
      return true;
    }

    const envPoll = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/work\/poll$/);
    if (envPoll && method === "GET") {
      const env = environments.get(envPoll[1]);
      if (!env) {
        sendJson(res, { error: { type: "not_found_error", message: "environment not found" } }, 404);
        return true;
      }
      env.online = true;
      env.lastSeenAt = nowIso();
      if (env.workQueue.length > 0) {
        sendJson(res, env.workQueue.shift());
        return true;
      }
      let settled = false;
      const done = (work) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        env.waiters.delete(done);
        if (res.writableEnded || res.destroyed) return;
        if (work) sendJson(res, work);
        else {
          res.writeHead(204, { "cache-control": "no-store" });
          res.end();
        }
      };
      const timer = setTimeout(() => done(null), pollTimeoutMs);
      timer.unref?.();
      env.waiters.add(done);
      req.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          env.waiters.delete(done);
        }
      });
      return true;
    }

    const envWorkAction = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/work\/([A-Za-z0-9_-]{1,256})\/(ack|heartbeat|stop)$/);
    if (envWorkAction && method === "POST") {
      readRawBody(req).then(() => {
        const env = environments.get(envWorkAction[1]);
        if (env) env.lastSeenAt = nowIso();
        sendJson(res, { ok: true });
      });
      return true;
    }

    const envReconnect = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/bridge\/reconnect$/);
    if (envReconnect && method === "POST") {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const env = environments.get(envReconnect[1]);
        if (env && typeof body.session_id === "string") {
          const s = createSession({ id: body.session_id, environmentId: env.id });
          enqueueWork(env.id, s, effectiveApiBase);
        }
        sendJson(res, { ok: true });
      });
      return true;
    }

    // 2. 会话创建：POST /v1/code/sessions 与 POST /v1/sessions
    if (method === "POST" && (p === "/v1/code/sessions" || p === "/v1/sessions")) {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const s = createSession({
          title: body.title || "Remote session",
          environmentId: body.environment_id || null,
          tags: body.tags || [],
        });
        if (Array.isArray(body.events) && body.events.length) {
          ingestWorkerEvents(s, body.events);
        }
        const view = sessionSummary(s);
        sendJson(res, { ...view, session: view });
      });
      return true;
    }

    // 3. 单个会话与 CCR v2 Worker 端点：/v1/(code/)?sessions/:id*
    const sessMatch = p.match(/^\/v1\/(?:code\/)?sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})(?:\/(.*))?$/);
    if (!sessMatch) return false;
    const sessionId = canonicalSessionId(sessMatch[1]);
    const sub = sessMatch[2] || "";

    // GET 会话详情（兼容 session_* 与 cse_* 两种前缀；不存在返回 404）
    if (method === "GET" && sub === "") {
      const s = findSession(sessionId);
      if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
      const view = sessionSummary(s);
      sendJson(res, { ...view, session: view });
      return true;
    }

    if (method === "POST" && (sub === "archive" || sub === "unarchive" || sub === "update")) {
      readRawBody(req).then((raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (sub === "archive") s.status = "archived";
        else if (sub === "unarchive") s.status = "idle";
        else if (typeof body.title === "string" && body.title.trim()) s.title = body.title.trim();
        s.updatedAt = nowIso();
        notifyMobile(s);
        const view = sessionSummary(s);
        sendJson(res, { ...view, session: view });
      });
      return true;
    }

    // POST /v1/code/sessions/:id/bridge -> 返回 worker_jwt / expires_in / api_base_url / worker_epoch
    if (method === "POST" && sub === "bridge") {
      readRawBody(req).then((raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (Number.isSafeInteger(body.expected_epoch) && s.workerEpoch > 0 && body.expected_epoch !== s.workerEpoch) {
          return sendJson(res, {
            error: { type: "conflict_error", message: "worker epoch mismatch" },
            expected_epoch: body.expected_epoch,
            actual_epoch: s.workerEpoch,
          }, 409);
        }
        s.workerEpoch += 1;
        s.updatedAt = nowIso();
        sendJson(res, {
          worker_jwt: mintLocalJwt(s.id, 3600),
          expires_in: 3600,
          api_base_url: effectiveApiBase,
          worker_epoch: s.workerEpoch,
        });
      });
      return true;
    }

    // CCR v2 worker 注册 / 状态读写 / 心跳 / 事件上报
    if (method === "POST" && sub === "worker/register") {
      readRawBody(req).then(() => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        s.workerEpoch += 1;
        s.updatedAt = nowIso();
        sendJson(res, { worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker") {
      const s = findSession(sessionId) || createSession({ id: sessionId });
      sendJson(res, {
        worker_status: s.status,
        status: s.status,
        worker_epoch: s.workerEpoch,
        external_metadata: s.externalMetadata ?? null,
      });
      return true;
    }

    if ((method === "POST" || method === "PUT") && sub === "worker") {
      readRawBody(req).then((raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (typeof body.worker_status === "string") s.status = body.worker_status;
        else if (typeof body.status === "string") s.status = body.status;
        if (body.external_metadata !== undefined) s.externalMetadata = body.external_metadata;
        s.updatedAt = nowIso();
        notifyMobile(s);
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "POST" && sub === "worker/heartbeat") {
      readRawBody(req).then(() => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        s.updatedAt = nowIso();
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker/events") {
      const s = findSession(sessionId) || createSession({ id: sessionId });
      sendJson(res, { events: s.workerEvents, data: s.workerEvents });
      return true;
    }

    if (method === "POST" && (sub === "worker/events" || sub === "worker/event-batch")) {
      readRawBody(req).then((raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        ingestWorkerEvents(s, parseJson(raw));
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker/internal-events") {
      sendJson(res, { events: [], data: [] });
      return true;
    }

    if (method === "POST" && (sub === "worker/internal-events" || sub === "worker/events/delivery" || sub === "device_events" || sub === "tool_hosts/refuse")) {
      readRawBody(req).then(() => sendJson(res, { ok: true }));
      return true;
    }

    if (method === "POST" && sub === "worker/agent-metadata-events/batch-get") {
      readRawBody(req).then(() => sendJson(res, { events: [] }));
      return true;
    }

    // CCR v2 worker SSE 流：向 Desktop / CLI 推送手机指令与权限决定
    if (method === "GET" && (sub === "worker/events/stream" || sub === "events/stream")) {
      const s = sessions.get(sessionId) || createSession({ id: sessionId });
      const fromSeq = Math.max(
        Number.parseInt(url.searchParams.get("from_sequence_num") || "", 10) || 0,
        Number.parseInt(String(req.headers["last-event-id"] || ""), 10) || 0,
      );
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      for (const evt of s.clientEvents) {
        if (evt.sequence_num > fromSeq) {
          writeSse(res, "client_event", evt, evt.sequence_num);
        }
      }
      s.workerStreams.add(res);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        s.workerStreams.delete(res);
      });
      return true;
    }

    // 客户端读写事件：GET/POST /v1/(code/)?sessions/:id/events
    if (sub === "events") {
      const s = sessions.get(sessionId) || createSession({ id: sessionId });
      if (method === "GET") {
        sendJson(res, { data: s.workerEvents, events: s.workerEvents });
        return true;
      }
      if (method === "POST") {
        readRawBody(req).then((raw) => {
          const body = parseJson(raw);
          const list = Array.isArray(body?.events) ? body.events : [body];
          for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const eventType = String(item.type || item.event_type || "user");
            pushClientEvent(s, eventType, item);
          }
          sendJson(res, { ok: true });
        });
        return true;
      }
    }

    return false;
  }

  // ── 手机 Web / PWA HTTP 处理器 ──────────────────────────────
  function handleMobileHttp(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;

    if (method === "GET" && p === "/") {
      return sendHtml(res, mobilePwaHtml());
    }
    if (method === "GET" && p === "/manifest.webmanifest") {
      return sendJson(res, {
        name: "ClaudeMom Remote",
        short_name: "ClaudeMom",
        start_url: "/",
        display: "standalone",
        background_color: "#141413",
        theme_color: "#141413",
      });
    }
    if (method === "GET" && p === "/api/remote/health") {
      return sendJson(res, {
        ok: true,
        environments: environments.size,
        onlineEnvironments: [...environments.values()].filter((e) => e.online).length,
        sessions: sessions.size,
      });
    }
    if (method === "POST" && p === "/api/remote/pair") {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        if (!consumePairCode(body.code || body.token)) {
          return sendJson(res, { error: "invalid_or_expired_code" }, 403);
        }
        sendJson(res, { ok: true }, 200, {
          "set-cookie": `claude_remote_token=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
        });
      });
      return;
    }

    // 以下所有 /api/remote/* 均需强鉴权
    if (!p.startsWith("/api/remote/")) {
      return sendJson(res, { error: "not_found" }, 404);
    }
    if (!isAuthorizedMobile(req)) {
      return sendJson(res, { error: "unauthorized" }, 401);
    }

    if (method === "GET" && p === "/api/remote/overview") {
      const envs = [...environments.values()].map(envView);
      const sess = [...sessions.values()]
        .map(sessionSummary)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      return sendJson(res, { environments: envs, sessions: sess });
    }

    if (method === "POST" && p === "/api/remote/sessions") {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const envId = typeof body.environmentId === "string" && environments.has(body.environmentId)
          ? body.environmentId
          : [...environments.values()].find((e) => e.online)?.id || null;
        if (!envId) {
          return sendJson(res, { error: "no_online_environment" }, 409);
        }
        const session = createSession({ title: body.title || "手机远程任务", environmentId: envId });
        const work = enqueueWork(envId, session, apiBaseUrl);
        if (typeof body.prompt === "string" && body.prompt.trim()) {
          sendUserMessage(session, body.prompt.trim());
        }
        sendJson(res, { session: sessionDetail(session), workId: work?.id || null }, 201);
      });
      return;
    }

    const detail = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})$/);
    if (detail && method === "GET") {
      const s = sessions.get(detail[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      return sendJson(res, { session: sessionDetail(s) });
    }

    const stream = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/stream$/);
    if (stream && method === "GET") {
      const s = sessions.get(stream[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      writeSse(res, "snapshot", sessionDetail(s));
      s.mobileStreams.add(res);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        s.mobileStreams.delete(res);
      });
      return;
    }

    const msgRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/messages$/);
    if (msgRoute && method === "POST") {
      const s = sessions.get(msgRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return sendJson(res, { error: "empty_message" }, 400);
        const evt = sendUserMessage(s, text);
        sendJson(res, { ok: true, sequence_num: evt.sequence_num });
      });
      return;
    }

    const permRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/permissions\/([A-Za-z0-9_-]{1,128})$/);
    if (permRoute && method === "POST") {
      const s = sessions.get(permRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const behavior = body.behavior === "allow" ? "allow" : "deny";
        const evt = sendPermissionDecision(s, permRoute[2], {
          behavior,
          message: typeof body.message === "string" ? body.message : "",
          updatedInput: body.updatedInput,
        });
        sendJson(res, { ok: true, behavior, sequence_num: evt.sequence_num });
      });
      return;
    }

    const intRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/interrupt$/);
    if (intRoute && method === "POST") {
      const s = sessions.get(intRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then(() => {
        const evt = sendInterrupt(s);
        sendJson(res, { ok: true, sequence_num: evt.sequence_num });
      });
      return;
    }

    sendJson(res, { error: "not_found" }, 404);
  }

  let mobileServer = null;
  let mobilePort = null;
  let mobileHost = "127.0.0.1";

  function startMobileServer({ port = 0, host = "127.0.0.1" } = {}) {
    if (mobileServer) return Promise.resolve({ host: mobileHost, port: mobilePort });
    mobileHost = host;
    mobileServer = http.createServer(handleMobileHttp);
    return new Promise((resolve, reject) => {
      mobileServer.once("error", reject);
      mobileServer.listen(port, host, () => {
        mobilePort = mobileServer.address().port;
        log(`remote-bridge mobile server listening on http://${host}:${mobilePort}`);
        resolve({ host: mobileHost, port: mobilePort });
      });
    });
  }

  function pairingInfo() {
    if (!mobilePort) return null;
    const code = mintPairCode();
    const connectHost = mobileHost === "0.0.0.0" ? detectLanIp() : mobileHost;
    return {
      host: mobileHost,
      port: mobilePort,
      url: `http://${connectHost}:${mobilePort}/#pair=${code}`,
      pairCode: code,
      environments: [...environments.values()].map(envView),
      sessions: [...sessions.values()].map(sessionSummary),
    };
  }

  function close() {
    for (const env of environments.values()) {
      for (const waiter of env.waiters) waiter(null);
      env.waiters.clear();
    }
    for (const s of sessions.values()) {
      for (const r of s.workerStreams) { try { r.end(); } catch {} }
      for (const r of s.mobileStreams) { try { r.end(); } catch {} }
      s.workerStreams.clear();
      s.mobileStreams.clear();
    }
    if (mobileServer) {
      const srv = mobileServer;
      mobileServer = null;
      mobilePort = null;
      return new Promise((resolve) => srv.close(() => resolve()));
    }
    return Promise.resolve();
  }

  return {
    handleBridgeApi,
    handleMobileHttp,
    startMobileServer,
    pairingInfo,
    mintPairCode,
    accessToken,
    environments,
    sessions,
    createSession,
    enqueueWork,
    sendUserMessage,
    sendPermissionDecision,
    sendInterrupt,
    close,
  };
}
