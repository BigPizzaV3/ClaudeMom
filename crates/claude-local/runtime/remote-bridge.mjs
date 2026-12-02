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
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
// Claude CLI 的 work/poll 超时是 10s，这里必须短于 10s（6s），否则客户端会误判超时并进入重连退避。
const DEFAULT_POLL_TIMEOUT_MS = 6_000;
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
    session_id: subject,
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
      model: typeof payload.message.model === "string" ? payload.message.model : undefined,
      text: textParts.join(""),
      tools,
      createdAt,
    };
  }

  if (type === "system" && payload.subtype === "init") {
    return {
      kind: "init",
      id,
      model: typeof payload.model === "string" ? payload.model : undefined,
      permissionMode: typeof payload.permissionMode === "string" ? payload.permissionMode : undefined,
      cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
      createdAt,
    };
  }

  if (type === "control_response" && payload.response && typeof payload.response === "object") {
    const r = payload.response;
    const inner = r.response && typeof r.response === "object" ? r.response : {};
    return {
      kind: "control_response",
      id,
      requestId: String(r.request_id || ""),
      subtype: String(r.subtype || ""),
      error: typeof r.error === "string" ? r.error : undefined,
      model: typeof inner.model === "string" ? inner.model : undefined,
      mode: typeof inner.mode === "string" ? inner.mode : undefined,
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
    const candidates = [];
    for (const [name, list] of Object.entries(nets)) {
      for (const info of list || []) {
        if (info.family !== "IPv4" || info.internal) continue;
        const ip = info.address;
        // 跳过链路本地地址与常见代理 TUN 虚拟网段（198.18.0.0/15）
        if (ip.startsWith("169.254.") || ip.startsWith("198.18.") || ip.startsWith("198.19.")) continue;
        const isPrivate = ip.startsWith("192.168.") || ip.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
        const isTun = /^(utun|tun|tap|ppp)/i.test(name);
        candidates.push({ ip, score: (isPrivate ? 2 : 0) + (isTun ? 0 : 1) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    if (candidates.length) return candidates[0].ip;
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
:root{color-scheme:dark light;--bg:#141413;--card:#1f1e1c;--elev:#282724;--line:#33312d;--fg:#f4f1ea;--muted:#a39d93;--accent:#d97757;--ok:#3fb950;--warn:#e3b341;--err:#f85149}
@media(prefers-color-scheme:light){:root{--bg:#faf9f5;--card:#ffffff;--elev:#f3f1eb;--line:#e5e2da;--fg:#1f1e1d;--muted:#6e6a63}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
body{display:flex;flex-direction:column;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}
header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--card);flex-shrink:0}
header h1{margin:0;font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.title-btn{background:transparent;border:0;color:inherit;padding:2px 6px;border-radius:8px;text-align:left;min-width:0;cursor:pointer;font-weight:600;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.title-btn:hover{background:var(--elev)}
.badge{font-size:12px;padding:2px 9px;border-radius:99px;background:var(--line);color:var(--fg);flex-shrink:0;white-space:nowrap}
.badge.ok{background:color-mix(in srgb,var(--ok) 20%,transparent);color:var(--ok)}
.badge.warn{background:color-mix(in srgb,var(--warn) 22%,transparent);color:var(--warn)}
.badge.err{background:color-mix(in srgb,var(--err) 22%,transparent);color:var(--err)}
.pill{font-size:11px;padding:1px 7px;border-radius:6px;background:var(--elev);color:var(--muted);border:1px solid var(--line);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
main{flex:1;overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px;max-width:960px;width:100%;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px}
.row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.row-nowrap{display:flex;gap:8px;align-items:center;min-width:0}
.item-card{padding:11px 12px;border:1px solid var(--line);border-radius:11px;display:flex;gap:10px;align-items:center;justify-content:space-between;background:var(--bg);transition:border-color .15s}
.item-card.clickable{cursor:pointer}
.item-card.clickable:hover{border-color:var(--accent)}
button{border:0;border-radius:10px;padding:8px 13px;font:inherit;font-size:14px;font-weight:600;cursor:pointer;background:var(--accent);color:#fff;flex-shrink:0}
button:disabled{opacity:.45;cursor:not-allowed}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
button.ghost:hover:not(:disabled){background:var(--elev)}
button.ok{background:var(--ok);color:#0b1a0e}
button.err{background:var(--err);color:#fff}
button.sm{padding:5px 9px;font-size:12px;border-radius:8px}
input,textarea,select{width:100%;border:1px solid var(--line);border-radius:10px;padding:9px 11px;font:inherit;font-size:14px;background:var(--bg);color:var(--fg)}
select.compact{width:auto;max-width:260px;padding:5px 9px;font-size:12px;border-radius:8px;background:var(--elev)}
.toast{position:fixed;left:50%;bottom:84px;transform:translateX(-50%);background:var(--card);border:1px solid var(--line);color:var(--fg);padding:8px 14px;border-radius:10px;font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,.35);z-index:99;max-width:90vw}
.toast.err{border-color:var(--err);color:var(--err)}
.msg{padding:10px 13px;border-radius:13px;word-break:break-word;max-width:92%;line-height:1.55}
.msg.user{align-self:flex-end;background:var(--accent);color:#fff;white-space:pre-wrap}
.msg.assistant{align-self:flex-start;background:var(--card);border:1px solid var(--line)}
.msg.error{align-self:flex-start;background:color-mix(in srgb,var(--err) 12%,var(--card));border:1px solid color-mix(in srgb,var(--err) 45%,var(--line));color:var(--err);white-space:pre-wrap}
.msg.system{align-self:center;font-size:12px;color:var(--muted);padding:4px 10px;background:var(--elev);border-radius:99px}
.msg pre{margin:8px 0;padding:10px;border-radius:8px;background:var(--bg);border:1px solid var(--line);overflow:auto;font-size:12.5px;line-height:1.45}
.msg code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:var(--elev);padding:1px 4px;border-radius:4px}
.msg pre code{background:transparent;padding:0;font-size:inherit}
.tool-box{margin-top:8px;border:1px solid var(--line);border-radius:9px;background:var(--bg);padding:6px 10px;font-size:12.5px}
.tool-box summary{cursor:pointer;color:var(--muted);font-weight:500}
.tool-box pre{margin:6px 0 2px;font-size:12px;max-height:200px}
.perm{border:1.5px solid var(--warn);background:color-mix(in srgb,var(--warn) 10%,var(--card));border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px}
.perm pre{margin:0;padding:8px;border-radius:8px;background:var(--bg);overflow:auto;font-size:12px;max-height:180px}
.composer-wrap{border-top:1px solid var(--line);background:var(--card);flex-shrink:0}
.composer-inner{max-width:960px;margin:0 auto;padding:8px 14px 10px;display:flex;flex-direction:column;gap:8px}
.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.composer{display:flex;gap:8px;align-items:flex-end}
.composer textarea{resize:none;min-height:40px;max-height:140px;line-height:1.45}
.muted{color:var(--muted);font-size:12.5px}
.meta{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:3px}
.hidden{display:none!important}
</style>
</head>
<body>
<header>
  <div class="row-nowrap" style="flex:1">
    <button id="backBtn" class="ghost sm hidden">返回</button>
    <h1 id="pageTitle">ClaudeMom 遥控</h1>
    <button id="renameTitleBtn" class="title-btn hidden" title="点击重命名会话"></button>
  </div>
  <span id="connBadge" class="badge">未连接</span>
</header>

<main id="pairView" class="hidden">
  <div class="card">
    <h2 style="margin:0 0 6px;font-size:16px">配对这台设备</h2>
    <p class="muted" style="margin:0 0 12px">扫描电脑上的配对二维码，或输入配对码 / Token 连接本地 Claude Desktop。</p>
    <input id="pairInput" placeholder="输入配对码或 Token" autocomplete="off">
    <div style="height:10px"></div>
    <button id="pairBtn" style="width:100%">连接</button>
    <p id="pairErr" class="muted" style="color:var(--err);margin:8px 0 0"></p>
  </div>
</main>

<main id="homeView" class="hidden">
  <div class="card">
    <div class="row" style="margin-bottom:10px">
      <strong>新建会话默认配置</strong>
      <button id="refreshBtn" class="ghost sm">刷新</button>
    </div>
    <div class="toolbar">
      <label class="muted">模型</label>
      <select id="homeModelSelect" class="compact"></select>
      <label class="muted">权限</label>
      <select id="homeModeSelect" class="compact">
        <option value="default">默认询问</option>
        <option value="acceptEdits">自动允许编辑</option>
        <option value="plan">仅规划</option>
      </select>
    </div>
  </div>
  <div class="card">
    <div class="row">
      <strong>在线电脑 / 工作目录</strong>
      <span id="envCount" class="muted"></span>
    </div>
    <div id="envList" style="margin-top:10px;display:flex;flex-direction:column;gap:8px"></div>
  </div>
  <div class="card">
    <div class="row">
      <strong>远程会话</strong>
      <span id="sessCount" class="muted"></span>
    </div>
    <div id="sessionList" style="margin-top:10px;display:flex;flex-direction:column;gap:8px"></div>
  </div>
</main>

<main id="chatView" class="hidden">
  <div id="permArea" style="display:flex;flex-direction:column;gap:8px"></div>
  <div id="msgList" style="display:flex;flex-direction:column;gap:10px"></div>
</main>

<div id="composerBar" class="composer-wrap hidden">
  <div class="composer-inner">
    <div class="toolbar">
      <select id="chatModelSelect" class="compact" title="切换当前会话模型"></select>
      <select id="chatModeSelect" class="compact" title="切换当前会话权限模式">
        <option value="default">默认询问</option>
        <option value="acceptEdits">自动允许编辑</option>
        <option value="plan">仅规划</option>
      </select>
      <span id="chatWorkerHint" class="muted"></span>
    </div>
    <div class="composer">
      <textarea id="promptInput" rows="1" placeholder="发指令给电脑上的 Claude（Enter 发送，Shift+Enter 换行）..."></textarea>
      <button id="sendBtn">发送</button>
      <button id="stopBtn" class="ghost">停止</button>
    </div>
  </div>
</div>

<div id="toast" class="toast hidden"></div>

<script>
(() => {
  const $ = (id) => document.getElementById(id);
  let activeSession = null;
  let activeSessionData = null;
  let es = null;
  let esRetryTimer = null;
  let catalog = { defaultModel: "", models: [] };
  let envMap = new Map();
  let toastTimer = null;

  function showToast(msg, isErr = false) {
    const el = $("toast");
    el.textContent = msg;
    el.className = "toast" + (isErr ? " err" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  function modelLabel(id) {
    if (!id) return "";
    const hit = (catalog.models || []).find((m) => m.id === id);
    return hit ? hit.name : id;
  }

  function populateModelSelect(sel, selectedId) {
    const list = catalog.models || [];
    sel.innerHTML = "";
    const seen = new Set();
    const addOpt = (id, label) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = label || id;
      sel.appendChild(opt);
    };
    if (!list.length) {
      addOpt(selectedId || "default", selectedId || "默认模型");
    } else {
      for (const m of list) addOpt(m.id, m.name || m.id);
      if (selectedId && !seen.has(selectedId)) addOpt(selectedId, selectedId);
    }
    if (selectedId && seen.has(selectedId)) sel.value = selectedId;
    else if (catalog.defaultModel && seen.has(catalog.defaultModel)) sel.value = catalog.defaultModel;
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function renderRichText(container, text) {
    const src = String(text || "");
    const parts = src.split(/(\`\`\`[\\s\\S]*?\`\`\`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("\`\`\`") && part.endsWith("\`\`\`")) {
        const inner = part.slice(3, -3).replace(/^[A-Za-z0-9_-]*\\n/, "");
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = inner;
        pre.appendChild(code);
        container.appendChild(pre);
      } else {
        const span = document.createElement("div");
        span.style.whiteSpace = "pre-wrap";
        span.innerHTML = escapeHtml(part)
          .replace(/\`([^\`\\n]+)\`/g, "<code>$1</code>")
          .replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<strong>$1</strong>");
        container.appendChild(span);
      }
    }
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const diff = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diff < 60) return "刚刚";
    if (diff < 3600) return Math.floor(diff / 60) + " 分钟前";
    if (diff < 86400) return Math.floor(diff / 3600) + " 小时前";
    return (d.getMonth() + 1) + "/" + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function shortDir(dir) {
    if (!dir || dir === "no-folder") return "无目录";
    const parts = String(dir).split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : dir;
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ("HTTP " + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function show(view) {
    $("pairView").classList.toggle("hidden", view !== "pair");
    $("homeView").classList.toggle("hidden", view !== "home");
    $("chatView").classList.toggle("hidden", view !== "chat");
    $("composerBar").classList.toggle("hidden", view !== "chat");
    $("backBtn").classList.toggle("hidden", view !== "chat");
    $("pageTitle").classList.toggle("hidden", view === "chat");
    $("renameTitleBtn").classList.toggle("hidden", view !== "chat");
  }

  function closeStream() {
    clearTimeout(esRetryTimer);
    esRetryTimer = null;
    if (es) { es.close(); es = null; }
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
      catalog = {
        defaultModel: data.defaultModel || "",
        models: Array.isArray(data.models) ? data.models : [],
      };
      const prevHomeModel = $("homeModelSelect").value;
      populateModelSelect($("homeModelSelect"), prevHomeModel || catalog.defaultModel);

      envMap = new Map((data.environments || []).map((e) => [e.id, e]));
      const online = (data.environments || []).filter((e) => e.online);
      $("connBadge").textContent = online.length ? (online.length + " 个工作区在线") : "等待 Desktop";
      $("connBadge").className = "badge " + (online.length ? "ok" : "warn");
      $("envCount").textContent = (data.environments || []).length + " 个";

      const envEl = $("envList");
      envEl.innerHTML = "";
      if (!data.environments.length) {
        envEl.innerHTML = '<div class="muted">还没有已注册的 Claude Desktop 环境。请在电脑上打开 Claude Desktop 的 Remote Control。</div>';
      }
      for (const env of data.environments) {
        const div = document.createElement("div");
        div.className = "item-card";
        const info = document.createElement("div");
        info.style.cssText = "min-width:0;flex:1";
        const titleEl = document.createElement("div");
        titleEl.style.fontWeight = "600";
        titleEl.textContent = shortDir(env.directory) + (env.branch ? (" (" + env.branch + ")") : "");
        const subEl = document.createElement("div");
        subEl.className = "muted";
        subEl.style.cssText = "word-break:break-all";
        subEl.textContent = (env.directory || "默认目录") + " · " + (env.machineName || env.id) + (env.online ? " · 在线" : " · 离线");
        info.append(titleEl, subEl);
        const btn = document.createElement("button");
        btn.textContent = "新建会话";
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const selectedModel = $("homeModelSelect").value || undefined;
            const selectedMode = $("homeModeSelect").value || "default";
            const created = await api("/api/remote/sessions", {
              method: "POST",
              body: JSON.stringify({
                environmentId: env.id,
                title: shortDir(env.directory) + " 远程任务",
                model: selectedModel,
                permissionMode: selectedMode,
              }),
            });
            await openSession(created.session.id);
          } catch (err) {
            showToast("创建失败：" + (err.message || err), true);
          } finally {
            btn.disabled = false;
          }
        };
        div.append(info, btn);
        envEl.appendChild(div);
      }

      const sessEl = $("sessionList");
      sessEl.innerHTML = "";
      $("sessCount").textContent = (data.sessions || []).length + " 条";
      if (!data.sessions.length) {
        sessEl.innerHTML = '<div class="muted">暂无会话，点上方工作区的「新建会话」开始，或在电脑端开启某会话的 Remote Control。</div>';
      }
      for (const s of data.sessions) {
        const div = document.createElement("div");
        div.className = "item-card clickable";
        const info = document.createElement("div");
        info.style.cssText = "min-width:0;flex:1";
        const titleEl = document.createElement("div");
        titleEl.style.fontWeight = "600";
        titleEl.textContent = s.title || s.id;
        const meta = document.createElement("div");
        meta.className = "meta";
        const dirText = s.directory || envMap.get(s.environment_id)?.directory || "";
        if (dirText) {
          const p = document.createElement("span");
          p.className = "pill";
          p.textContent = shortDir(dirText);
          meta.appendChild(p);
        }
        if (s.model) {
          const m = document.createElement("span");
          m.className = "pill";
          m.textContent = modelLabel(s.model);
          meta.appendChild(m);
        }
        const t = document.createElement("span");
        t.className = "muted";
        t.textContent = (s.messageCount ? (s.messageCount + " 条消息 · ") : "") + formatTime(s.updated_at);
        meta.appendChild(t);
        info.append(titleEl, meta);

        const right = document.createElement("div");
        right.className = "row-nowrap";
        const b = document.createElement("span");
        if (s.pendingPermissions > 0) {
          b.className = "badge warn";
          b.textContent = "待审批 " + s.pendingPermissions;
        } else if (s.status === "running") {
          b.className = "badge ok";
          b.textContent = "运行中";
        } else if (s.workerConnected) {
          b.className = "badge ok";
          b.textContent = "已连接";
        } else {
          b.className = "badge";
          b.textContent = "待唤醒";
        }
        const delBtn = document.createElement("button");
        delBtn.className = "ghost sm";
        delBtn.textContent = "删除";
        delBtn.onclick = async (ev) => {
          ev.stopPropagation();
          try {
            await api("/api/remote/sessions/" + encodeURIComponent(s.id), { method: "DELETE" });
            showToast("已删除会话");
            await loadHome();
          } catch (err) {
            showToast("删除失败：" + (err.message || err), true);
          }
        };
        right.append(b, delBtn);
        div.append(info, right);
        div.onclick = () => openSession(s.id);
        sessEl.appendChild(div);
      }
    } catch (e) {
      show("pair");
      $("connBadge").textContent = "需配对";
      $("connBadge").className = "badge";
      if (e && e.status !== 401) {
        $("pairErr").textContent = "加载失败：" + (e.message || e);
      }
    }
  }

  function renderSession(s) {
    activeSessionData = s;
    $("renameTitleBtn").textContent = s.title || s.id;
    if (s.pendingPermissions && s.pendingPermissions.length) {
      $("connBadge").textContent = "待审批 " + s.pendingPermissions.length;
      $("connBadge").className = "badge warn";
    } else if (s.status === "running") {
      $("connBadge").textContent = "运行中";
      $("connBadge").className = "badge ok";
    } else if (s.workerConnected) {
      $("connBadge").textContent = "Desktop 已连接";
      $("connBadge").className = "badge ok";
    } else {
      $("connBadge").textContent = "待唤醒";
      $("connBadge").className = "badge";
    }

    populateModelSelect($("chatModelSelect"), s.model || catalog.defaultModel);
    if (s.permissionMode && ["default", "acceptEdits", "plan"].includes(s.permissionMode)) {
      $("chatModeSelect").value = s.permissionMode;
    }
    const dir = s.directory || envMap.get(s.environment_id)?.directory || "";
    $("chatWorkerHint").textContent = (dir ? (shortDir(dir) + " · ") : "") + (s.workerConnected ? "已附着 Desktop" : "发消息将自动唤醒 Desktop");
    $("stopBtn").disabled = s.status !== "running";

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

    const chatEl = $("chatView");
    const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
    const msgList = $("msgList");
    msgList.innerHTML = "";
    let rendered = 0;
    for (const item of (s.timeline || [])) {
      if (item.kind === "user") {
        if (!item.text) continue;
        const div = document.createElement("div");
        div.className = "msg user";
        div.textContent = item.text;
        msgList.appendChild(div);
        rendered++;
      } else if (item.kind === "assistant") {
        if (!item.text && !(item.tools && item.tools.length)) continue;
        const div = document.createElement("div");
        div.className = "msg assistant";
        if (item.text) renderRichText(div, item.text);
        if (item.tools && item.tools.length) {
          for (const t of item.tools) {
            const det = document.createElement("details");
            det.className = "tool-box";
            const sum = document.createElement("summary");
            const cmd = t.input && typeof t.input.command === "string" ? (" · " + t.input.command.slice(0, 60)) : "";
            sum.textContent = "调用工具：" + (t.name || "tool") + cmd;
            const pre = document.createElement("pre");
            pre.textContent = JSON.stringify(t.input || {}, null, 2);
            det.append(sum, pre);
            div.appendChild(det);
          }
        }
        msgList.appendChild(div);
        rendered++;
      } else if (item.kind === "result") {
        if (!item.text) continue;
        const div = document.createElement("div");
        div.className = item.isError ? "msg error" : "msg assistant";
        if (item.isError) div.textContent = item.text;
        else renderRichText(div, item.text);
        msgList.appendChild(div);
        rendered++;
      } else if (item.kind === "system" && item.text) {
        const div = document.createElement("div");
        div.className = "msg system";
        div.textContent = item.text;
        msgList.appendChild(div);
        rendered++;
      }
    }
    if (!rendered) {
      const hint = document.createElement("div");
      hint.className = "msg system";
      hint.textContent = s.workerConnected
        ? "已连接电脑上的 Claude Desktop，直接在下方发消息即可开始。"
        : "会话已就绪，发一条消息会自动唤醒电脑上的 Claude Desktop。";
      msgList.appendChild(hint);
    }
    if (nearBottom) chatEl.scrollTop = chatEl.scrollHeight;
  }

  async function decidePerm(sessionId, requestId, behavior, updatedInput) {
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(sessionId) + "/permissions/" + encodeURIComponent(requestId), {
        method: "POST",
        body: JSON.stringify({ behavior, updatedInput }),
      });
    } catch (err) {
      showToast("审批提交失败：" + (err.message || err), true);
    }
  }

  function connectSessionStream(id) {
    closeStream();
    es = new EventSource("/api/remote/sessions/" + encodeURIComponent(id) + "/stream");
    es.addEventListener("snapshot", (ev) => {
      try { renderSession(JSON.parse(ev.data)); } catch {}
    });
    es.onerror = () => {
      if (activeSession !== id) return;
      closeStream();
      esRetryTimer = setTimeout(() => {
        if (activeSession === id) connectSessionStream(id);
      }, 2500);
    };
  }

  async function openSession(id) {
    closeStream();
    activeSession = id;
    show("chat");
    try {
      const data = await api("/api/remote/sessions/" + encodeURIComponent(id));
      renderSession(data.session);
      connectSessionStream(id);
      $("promptInput").focus();
    } catch (err) {
      showToast("打开会话失败：" + (err.message || err), true);
      activeSession = null;
      await loadHome();
    }
  }

  async function sendPrompt() {
    const input = $("promptInput");
    const text = input.value.trim();
    if (!text || !activeSession) return;
    input.value = "";
    input.style.height = "auto";
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/messages", {
        method: "POST",
        body: JSON.stringify({ text }),
      });
    } catch (err) {
      input.value = text;
      showToast("发送失败：" + (err.message || err), true);
    }
  }

  $("backBtn").onclick = () => {
    closeStream();
    activeSession = null;
    activeSessionData = null;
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
  $("sendBtn").onclick = sendPrompt;
  $("promptInput").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendPrompt();
    }
  });
  $("promptInput").addEventListener("input", () => {
    const el = $("promptInput");
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  });
  $("stopBtn").onclick = async () => {
    if (!activeSession) return;
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/interrupt", { method: "POST", body: "{}" });
      showToast("已发送停止指令");
    } catch (err) {
      showToast("停止失败：" + (err.message || err), true);
    }
  };
  $("chatModelSelect").onchange = async () => {
    if (!activeSession) return;
    const model = $("chatModelSelect").value;
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/model", {
        method: "POST",
        body: JSON.stringify({ model }),
      });
      showToast("已切换模型：" + modelLabel(model));
    } catch (err) {
      showToast("切换模型失败：" + (err.message || err), true);
    }
  };
  $("chatModeSelect").onchange = async () => {
    if (!activeSession) return;
    const mode = $("chatModeSelect").value;
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/mode", {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      showToast("已切换权限模式");
    } catch (err) {
      showToast("切换模式失败：" + (err.message || err), true);
    }
  };
  $("renameTitleBtn").onclick = async () => {
    if (!activeSession) return;
    const cur = activeSessionData?.title || "";
    const next = prompt("重命名会话", cur);
    if (!next || !next.trim() || next.trim() === cur) return;
    try {
      await api("/api/remote/sessions/" + encodeURIComponent(activeSession) + "/title", {
        method: "POST",
        body: JSON.stringify({ title: next.trim() }),
      });
      showToast("已重命名");
    } catch (err) {
      showToast("重命名失败：" + (err.message || err), true);
    }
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
  stateFile = null,
  getModels = () => ({ defaultModel: "", models: [] }),
  log = () => {},
} = {}) {
  const environments = new Map();
  const sessions = new Map();
  const cliSessionIndex = new Map(); // cliSessionId (UUID) -> canonical sessionId
  const watchStreams = new Set();
  let watchSeq = 1;
  const activePairCodes = new Map(); // code -> expiresAtMs
  let saveTimer = null;
  let stateDirty = false;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const NATIVE_CLAUDE_MODEL_RE = /^(?:claude-|opus|sonnet|haiku|default\b)/i;

  function toCseId(id) {
    return String(id || "").replace(/^session_/, "cse_");
  }

  function bindCliSession(session, cliId) {
    if (typeof cliId !== "string" || !UUID_RE.test(cliId)) return;
    if (session.cliSessionId && session.cliSessionId !== cliId) {
      cliSessionIndex.delete(session.cliSessionId);
    }
    session.cliSessionId = cliId;
    cliSessionIndex.set(cliId, session.id);
  }

  function flushState() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!stateFile || !stateDirty) return;
    try {
      const payload = {
        version: 1,
        sessions: [...sessions.values()].map((s) => ({
          id: s.id,
          cliSessionId: s.cliSessionId || "",
          title: s.title,
          environmentId: s.environmentId,
          directory: s.directory,
          model: s.model,
          modelOverride: s.modelOverride || "",
          permissionMode: s.permissionMode,
          tags: s.tags,
          clientMetadata: s.clientMetadata,
          status: s.status === "running" || s.status === "requires_action" ? "idle" : s.status,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          timeline: s.timeline.slice(-200),
        })),
      };
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      stateDirty = false;
    } catch (err) {
      log(`remote-bridge save state failed: ${err?.message || err}`);
    }
  }

  function scheduleSave() {
    if (!stateFile) return;
    stateDirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushState, 200);
    saveTimer.unref?.();
  }

  function loadState() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (!raw || !Array.isArray(raw.sessions)) return;
      for (const item of raw.sessions) {
        const sid = canonicalSessionId(item?.id);
        if (!sid || sessions.has(sid)) continue;
        const loaded = {
          id: sid,
          cliSessionId: typeof item.cliSessionId === "string" ? item.cliSessionId : "",
          title: String(item.title || "Remote session"),
          environmentId: typeof item.environmentId === "string" ? item.environmentId : null,
          directory: typeof item.directory === "string" ? item.directory : "",
          model: typeof item.model === "string" ? item.model : "",
          modelOverride: typeof item.modelOverride === "string" ? item.modelOverride : "",
          permissionMode: typeof item.permissionMode === "string" ? item.permissionMode : "default",
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          clientMetadata: item.clientMetadata && typeof item.clientMetadata === "object" ? item.clientMetadata : null,
          status: item.status === "archived" ? "archived" : "idle",
          workerEpoch: 0,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : nowIso(),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : nowIso(),
          nextSeq: 1,
          clientEvents: [],
          workerEvents: [],
          timeline: Array.isArray(item.timeline) ? item.timeline : [],
          pendingPermissions: new Map(),
          workerStreams: new Set(),
          mobileStreams: new Set(),
          dispatchedWorkIds: new Set(),
        };
        sessions.set(sid, loaded);
        if (loaded.cliSessionId) bindCliSession(loaded, loaded.cliSessionId);
      }
      if (sessions.size > 0) log(`remote-bridge loaded ${sessions.size} persisted session(s)`);
    } catch (err) {
      log(`remote-bridge load state failed: ${err?.message || err}`);
    }
  }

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

  function sessionSummary(s, { useCsePrefix = false } = {}) {
    const outId = useCsePrefix ? toCseId(s.id) : s.id;
    const messageCount = s.timeline.filter((t) => t.kind === "user" || t.kind === "assistant" || (t.kind === "result" && t.text)).length;
    return {
      id: outId,
      session_id: outId,
      title: s.title,
      environment_id: s.environmentId,
      directory: s.directory || (s.environmentId && environments.get(s.environmentId)?.directory) || "",
      model: s.model || "",
      permissionMode: s.permissionMode || "default",
      workerConnected: s.workerStreams.size > 0,
      messageCount,
      session_status: s.status,
      status: s.status,
      lifecycle_status: s.status,
      tags: s.tags,
      config: { origin: "web_claude_ai", ...(s.model ? { model: s.model } : {}), ...(s.directory ? { cwd: s.directory } : {}) },
      ...(s.clientMetadata ? { client_metadata: s.clientMetadata } : {}),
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

  function notifyWatchers(eventName, session) {
    if (!session?.environmentId) return;
    watchSeq += 1;
    const status = session.status === "archived"
      ? "SESSION_STATUS_ARCHIVED"
      : session.status === "failed"
        ? "SESSION_STATUS_FAILED"
        : "SESSION_STATUS_ACTIVE";
    const workerStatus = session.pendingPermissions.size > 0
      ? "WORKER_STATUS_REQUIRES_ACTION"
      : session.status === "running"
        ? "WORKER_STATUS_RUNNING"
        : "WORKER_STATUS_IDLE";
    const payload = {
      id: session.id,
      environment_id: session.environmentId,
      status,
      worker_status: workerStatus,
      last_event_at: session.updatedAt,
    };
    const token = `rt_${watchSeq}`;
    for (const res of [...watchStreams]) {
      if (!writeSse(res, eventName, payload, token)) watchStreams.delete(res);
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

  function matchEnvByDirectory(dir) {
    if (!dir || typeof dir !== "string") return null;
    for (const env of environments.values()) {
      if (env.directory === dir) return env;
    }
    return null;
  }

  function createSession({ id, title = "Remote session", environmentId = null, directory = "", model = "", permissionMode = "default", tags = [] } = {}) {
    const sessionId = canonicalSessionId(id) || `session_${randomHex(12)}`;
    if (sessions.has(sessionId)) {
      const existing = sessions.get(sessionId);
      if (environmentId && !existing.environmentId) existing.environmentId = environmentId;
      if (directory && !existing.directory) existing.directory = directory;
      if (model && !existing.model) existing.model = model;
      return existing;
    }
    const matchedEnv = environmentId ? environments.get(environmentId) : matchEnvByDirectory(directory);
    const resolvedEnvId = environmentId || matchedEnv?.id || null;
    const resolvedDir = directory || matchedEnv?.directory || "";
    const now = nowIso();
    const session = {
      id: sessionId,
      cliSessionId: "",
      title: String(title || "Remote session"),
      environmentId: resolvedEnvId,
      directory: resolvedDir,
      model: typeof model === "string" ? model : "",
      modelOverride: "",
      permissionMode: ["default", "acceptEdits", "plan"].includes(permissionMode) ? permissionMode : "default",
      tags: Array.isArray(tags) ? tags.map(String) : [],
      clientMetadata: null,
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
    notifyWatchers("added", session);
    scheduleSave();
    return session;
  }

  function resolveEnvForSession(session) {
    if (session.environmentId && environments.has(session.environmentId)) {
      return environments.get(session.environmentId);
    }
    if (session.directory) {
      const byDir = matchEnvByDirectory(session.directory);
      if (byDir) {
        session.environmentId = byDir.id;
        return byDir;
      }
    }
    const online = [...environments.values()].find((e) => e.online);
    if (online) {
      session.environmentId = online.id;
      if (!session.directory) session.directory = online.directory;
      return online;
    }
    return null;
  }

  function wakeSessionIfNeeded(session, overrideBaseUrl = apiBaseUrl) {
    if (session.workerStreams.size > 0) return null;
    const env = resolveEnvForSession(session);
    if (!env) return null;
    // 避免同一会话在 workQueue 里重复排队
    if (env.workQueue.some((w) => w?.data?.id === session.id)) return null;
    if (session.status === "archived") session.status = "idle";
    return enqueueWork(env.id, session, overrideBaseUrl);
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
    notifyWatchers("changed", session);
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
    wakeSessionIfNeeded(session, apiBaseUrl);
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function sendSetModel(session, model) {
    const next = typeof model === "string" ? model.trim() : "";
    if (!next) return null;
    session.model = next;
    session.modelOverride = next;
    let env = null;
    // 内置 claude-* / 别名走原生 CCR v2 set_model；第三方/Magpie 模型 ID 会被 Claude Code 本地拒绝，
    // 改为记录 modelOverride，在 proxy.mjs forwardGateway 按 cliSessionId 透明改写请求模型。
    if (NATIVE_CLAUDE_MODEL_RE.test(next)) {
      const payload = {
        type: "control_request",
        request_id: `req_model_${randomHex(6)}`,
        request: { subtype: "set_model", model: next },
      };
      env = pushClientEvent(session, "control_request", payload);
    }
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function resolveModelOverride(cliSessionId) {
    if (typeof cliSessionId === "string" && cliSessionId) {
      const sid = cliSessionIndex.get(cliSessionId);
      if (sid) {
        const s = sessions.get(sid);
        if (s?.modelOverride) return s.modelOverride;
      }
    }
    // 兜底：若刚发起远程会话且首条 /v1/messages 抢在 init 上报前到达，匹配唯一活跃中的带覆盖远程会话
    const active = [...sessions.values()].filter((s) => s.status === "running" && s.workerStreams.size > 0 && s.modelOverride);
    if (active.length === 1) return active[0].modelOverride;
    return "";
  }

  function sendSetPermissionMode(session, mode) {
    const allowed = new Set(["default", "acceptEdits", "plan"]);
    if (!allowed.has(mode)) return null;
    session.permissionMode = mode;
    const payload = {
      type: "control_request",
      request_id: `req_mode_${randomHex(6)}`,
      request: { subtype: "set_permission_mode", mode },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function sendRenameSession(session, title) {
    const next = String(title || "").trim().slice(0, 120);
    if (!next) return null;
    session.title = next;
    session.updatedAt = nowIso();
    const payload = {
      type: "control_request",
      request_id: `req_rename_${randomHex(6)}`,
      request: { subtype: "rename_session", title: next },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    notifyWatchers("changed", session);
    scheduleSave();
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
    scheduleSave();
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
      const rawPayload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
      if (rawPayload?.session_id) bindCliSession(session, rawPayload.session_id);
      const item = extractWorkerItem(raw);
      if (!item) continue;
      if (item.kind === "init") {
        if (item.model && !session.modelOverride) session.model = item.model;
        if (item.permissionMode) session.permissionMode = item.permissionMode;
        if (item.cwd && !session.directory) {
          session.directory = item.cwd;
          const env = matchEnvByDirectory(item.cwd);
          if (env && !session.environmentId) session.environmentId = env.id;
        }
      } else if (item.kind === "control_response") {
        if (item.model && !session.modelOverride) session.model = item.model;
        if (item.mode) session.permissionMode = item.mode;
        if (item.subtype === "error" && item.error) {
          session.timeline.push({ kind: "system", id: item.id, text: `操作失败：${item.error}`, createdAt: item.createdAt });
        }
      } else if (item.kind === "permission_request") {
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
        if (item.model && !session.modelOverride) session.model = item.model;
        const last = session.timeline[session.timeline.length - 1];
        if (last && last.kind === "assistant" && last.streaming) {
          last.text = item.text || last.text;
          last.tools = item.tools;
          last.streaming = false;
        } else if (!session.timeline.some((t) => t.kind === "assistant" && t.id === item.id)) {
          session.timeline.push(item);
        }
      } else if (item.kind === "result") {
        session.status = "idle";
        session.pendingPermissions.clear();
        const last = session.timeline[session.timeline.length - 1];
        const dupText = last && (last.kind === "assistant" || last.kind === "result") && last.text === item.text;
        if (item.text && !dupText) session.timeline.push(item);
        else if (dupText && item.isError) last.isError = true;
      } else if (item.kind === "user") {
        if (!session.timeline.some((t) => t.kind === "user" && t.id === item.id)) {
          session.timeline.push(item);
        }
      }
    }
    session.updatedAt = nowIso();
    notifyMobile(session);
    scheduleSave();
  }

  loadState();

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
          // Claude Desktop 的 J5 校验器强校验 HTTP 200（遇 204 会判为 Poll 失败并重连）；
          // Claude CLI 同时兼容 HTTP 200 + null（!y.data）。
          sendJson(res, null);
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

    // 1.5 Desktop 环境列表与清理：GET /v1/environment_providers/private/organizations/:org/environments
    if (method === "GET" && /^\/v1\/environment_providers\/private\/organizations\/[^/]+\/environments$/.test(p)) {
      const list = [...environments.values()].map((env) => ({
        environment_id: env.id,
        id: env.id,
        kind: "bridge",
        state: env.online ? "active" : "offline",
        bridge_info: {
          directory: env.directory,
          machine_name: env.machineName,
        },
      }));
      sendJson(res, { environments: list, data: list });
      return true;
    }

    // 2. 会话监听（SSE）、列表（含 resume_token）与创建：/v1/code/sessions*
    const wantsSse = typeof req.headers.accept === "string" && req.headers.accept.includes("text/event-stream");
    if (method === "GET" && (p === "/v1/code/sessions/watch" || (p === "/v1/code/sessions" && wantsSse))) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      watchStreams.add(res);
      writeSse(res, "sync", {}, `rt_${watchSeq}`);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        // Desktop watchSessions 将无 data 行的注释帧识别为 keepalive 并重置死流超时
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        watchStreams.delete(res);
      });
      return true;
    }

    if (method === "GET" && (p === "/v1/code/sessions" || p === "/v1/sessions") && !url.searchParams.get("chat_project_id")) {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
      const list = [...sessions.values()]
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, limit)
        .map(sessionSummary);
      sendJson(res, {
        data: list,
        sessions: list,
        items: list,
        resume_token: `rt_${watchSeq}`,
        has_more: false,
        next_cursor: null,
      });
      return true;
    }

    if (method === "POST" && (p === "/v1/code/sessions" || p === "/v1/sessions")) {
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const isCodeSessions = p === "/v1/code/sessions";
        const cwd = body.config?.cwd || body.session_context?.cwd || body.cwd || "";
        const model = body.config?.model || body.model || "";
        const s = createSession({
          title: body.title || "Remote session",
          environmentId: body.environment_id || null,
          directory: typeof cwd === "string" ? cwd : "",
          model: typeof model === "string" ? model : "",
          tags: body.tags || [],
        });
        if (Array.isArray(body.events) && body.events.length) {
          ingestWorkerEvents(s, body.events);
        }
        // Claude Code 2.1.331 强校验 POST /v1/code/sessions 返回的 session.id 必须以 cse_ 开头。
        const view = sessionSummary(s, { useCsePrefix: isCodeSessions });
        sendJson(res, { ...view, session: view });
      });
      return true;
    }

    // 3. 单个会话与 CCR v2 Worker 端点：/v1/(code/)?sessions/:id*
    const sessMatch = p.match(/^\/v1\/(?:code\/)?sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})(?:\/(.*))?$/);
    if (!sessMatch) return false;
    const rawSessionId = sessMatch[1];
    const sessionId = canonicalSessionId(rawSessionId);
    const sub = sessMatch[2] || "";

    // GET 会话详情（兼容 session_* 与 cse_* 两种前缀；不存在返回 404）
    if (method === "GET" && sub === "") {
      const s = findSession(sessionId);
      if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
      const view = sessionSummary(s, { useCsePrefix: rawSessionId.startsWith("cse_") });
      sendJson(res, { ...view, session: view });
      return true;
    }

    if ((method === "PUT" && sub === "") || (method === "POST" && (sub === "archive" || sub === "unarchive" || sub === "update"))) {
      readRawBody(req).then((raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (sub === "archive") s.status = "archived";
        else if (sub === "unarchive") s.status = "idle";
        else {
          if (typeof body.title === "string" && body.title.trim()) s.title = body.title.trim();
          if (body.client_metadata && typeof body.client_metadata === "object") {
            s.clientMetadata = { ...(s.clientMetadata || {}), ...body.client_metadata };
          }
        }
        s.updatedAt = nowIso();
        notifyMobile(s);
        notifyWatchers("changed", s);
        scheduleSave();
        const view = sessionSummary(s, { useCsePrefix: rawSessionId.startsWith("cse_") });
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
          worker_jwt: mintLocalJwt(rawSessionId, 3600),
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

    if (method === "POST" && (
      sub === "worker/internal-events" ||
      sub === "worker/events/delivery" ||
      sub === "device_events" ||
      sub === "tool_hosts/refuse" ||
      sub === "client/presence"
    )) {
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
      notifyMobile(s);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        s.workerStreams.delete(res);
        notifyMobile(s);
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
        .map((s) => sessionSummary(s))
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const catalog = getModels?.() || {};
      return sendJson(res, {
        environments: envs,
        sessions: sess,
        defaultModel: typeof catalog.defaultModel === "string" ? catalog.defaultModel : "",
        models: Array.isArray(catalog.models) ? catalog.models : [],
      });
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
        const model = typeof body.model === "string" ? body.model.trim() : "";
        const permissionMode = ["default", "acceptEdits", "plan"].includes(body.permissionMode)
          ? body.permissionMode
          : "default";
        const session = createSession({
          title: body.title || "手机远程任务",
          environmentId: envId,
          model,
          permissionMode,
        });
        const work = enqueueWork(envId, session, apiBaseUrl);
        if (model) sendSetModel(session, model);
        if (permissionMode !== "default") sendSetPermissionMode(session, permissionMode);
        if (typeof body.prompt === "string" && body.prompt.trim()) {
          sendUserMessage(session, body.prompt.trim());
        }
        sendJson(res, { session: sessionDetail(session), workId: work?.id || null }, 201);
      });
      return;
    }

    const detail = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})$/);
    if (detail && method === "GET") {
      const s = findSession(detail[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      return sendJson(res, { session: sessionDetail(s) });
    }

    if (detail && method === "DELETE") {
      const s = findSession(detail[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      for (const r of s.workerStreams) { try { r.end(); } catch {} }
      for (const r of s.mobileStreams) { try { r.end(); } catch {} }
      s.workerStreams.clear();
      s.mobileStreams.clear();
      sessions.delete(s.id);
      scheduleSave();
      return sendJson(res, { ok: true });
    }

    const stream = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/stream$/);
    if (stream && method === "GET") {
      const s = findSession(stream[1]);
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
      const s = findSession(msgRoute[1]);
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

    const modelRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/model$/);
    if (modelRoute && method === "POST") {
      const s = findSession(modelRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!model) return sendJson(res, { error: "empty_model" }, 400);
        const evt = sendSetModel(s, model);
        sendJson(res, { ok: true, model, sequence_num: evt?.sequence_num });
      });
      return;
    }

    const modeRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/mode$/);
    if (modeRoute && method === "POST") {
      const s = findSession(modeRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const mode = typeof body.mode === "string" ? body.mode.trim() : "";
        const evt = sendSetPermissionMode(s, mode);
        if (!evt) return sendJson(res, { error: "invalid_mode" }, 400);
        sendJson(res, { ok: true, mode, sequence_num: evt.sequence_num });
      });
      return;
    }

    const titleRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/title$/);
    if (titleRoute && method === "POST") {
      const s = findSession(titleRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      readRawBody(req).then((raw) => {
        const body = parseJson(raw);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) return sendJson(res, { error: "empty_title" }, 400);
        const evt = sendRenameSession(s, title);
        sendJson(res, { ok: true, title: s.title, sequence_num: evt?.sequence_num });
      });
      return;
    }

    const permRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/permissions\/([A-Za-z0-9_-]{1,128})$/);
    if (permRoute && method === "POST") {
      const s = findSession(permRoute[1]);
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
      const s = findSession(intRoute[1]);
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
    flushState();
    for (const env of environments.values()) {
      for (const waiter of env.waiters) waiter(null);
      env.waiters.clear();
    }
    for (const r of watchStreams) { try { r.end(); } catch {} }
    watchStreams.clear();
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
    sendSetModel,
    sendSetPermissionMode,
    sendRenameSession,
    resolveModelOverride,
    sendPermissionDecision,
    sendInterrupt,
    close,
  };
}
