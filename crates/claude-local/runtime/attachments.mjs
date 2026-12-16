// Desktop 的组织上传、会话上传和 Cowork 表单。原件只存于本代理的内存，不解析本机路径。
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileRecord, imageSize, pdfPages, uploadKind } from "./projects.mjs";

const MiB = 1024 * 1024;
const MAX_FILE = 10 * MiB;
const MAX_TEXT = MiB;
const MAX_HISTORY = 16 * MiB;
const MAX_STORE = 64 * MiB;
const MAX_AGE = 2 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COOKIE = "__Host-claudeLocalAttachments";
const unavailable = "附件不存在、已过期或不属于当前会话，请重新上传。";

class AttachmentError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, status = 400, message = "无效的附件请求。") {
  if (!ok) throw new AttachmentError(status, message);
}
function fail(json, res, err) {
  const known = err instanceof AttachmentError;
  const status = known ? err.status : 500;
  const message = known ? err.message : "本地附件处理失败。";
  const details = status === 415 ? { error_code: "invalid_file_type" } : undefined;
  json(res, { type: "error", error: { type: "invalid_request_error", message, details } }, status);
}

// 在缓存及解压之前限流。超限后继续丢弃请求体，保留连接送回 413。
function readLimited(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const abort = () => reject(new AttachmentError(400, "附件传输中断。"));
    req.once("error", abort);
    req.once("aborted", abort);
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else if (size - chunk.length <= limit) {
        chunks.length = 0;
        reject(new AttachmentError(413, "请求体过大。"));
      }
    });
    req.once("end", () => { if (size <= limit) resolve(Buffer.concat(chunks)); });
  });
}

async function readCompletion(req) {
  const limit = 4 * MiB;
  const bytes = await readLimited(req, limit);
  const encoding = (req.headers["content-encoding"] || "identity").toLowerCase().trim();
  const decode = new Map([["gzip", zlib.gunzipSync], ["x-gzip", zlib.gunzipSync], ["br", zlib.brotliDecompressSync], ["deflate", zlib.inflateSync]]).get(encoding);
  check(decode || encoding === "identity", 415, "不支持此请求编码。");
  try {
    const raw = decode ? decode(bytes, { maxOutputLength: limit }) : bytes;
    const body = JSON.parse(raw.toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch (err) {
    if (err.code === "ERR_BUFFER_TOO_LARGE") throw new AttachmentError(413, "解压后的请求体过大。");
  }
  throw new AttachmentError(400, "无法解析聊天请求。");
}

function safeName(name) {
  check(typeof name === "string" && name.trim() && name.length <= 255 && !/[\\/:\x00-\x1f\x7f]|%2f|%5c|^\.{1,2}$/i.test(name), 400, "附件名称无效。");
  return name;
}
function textFile(name, text) {
  check(typeof text === "string" && text.length && !text.includes("\0"), 415, "需要 UTF-8 文本附件。");
  check(Buffer.byteLength(text) <= MAX_TEXT, 413, "文本附件不能超过 1 MiB。");
  return { name: safeName(name), data: Buffer.from(text), mime: "text/plain", kind: "text" };
}
async function readUpload(req) {
  const type = req.headers["content-type"] || "";
  check(/^multipart\/form-data\s*;/i.test(type) && !req.headers["content-encoding"], 415, "需要 multipart 文件表单。");
  const raw = await readLimited(req, MAX_FILE + 65536);
  let form;
  try { form = await new Response(raw, { headers: { "content-type": type } }).formData(); }
  catch { throw new AttachmentError(400, "无法解析文件表单。"); }
  const parts = form.getAll("file");
  check(parts.length === 1 && parts[0] instanceof File, 400, "每次只能上传一个文件。");
  for (const [key, value] of form) {
    if (key !== "file") check(["client_upload_id", "reuse_first_upload", "announce_upload"].includes(key) && typeof value === "string" && value.length <= 256);
  }
  const [file] = parts;
  const name = safeName(file.name);
  check(file.size > 0, 400, "附件为空。");
  check(file.size <= MAX_FILE, 413, "单个附件不能超过 10 MiB。");
  const data = Buffer.from(await file.arrayBuffer());
  const kind = uploadKind(data);
  const mime = file.type.split(";")[0].toLowerCase();
  if (!kind && /\.(txt|md|csv|json|log|tsv)$/i.test(name) && /^(text\/(plain|markdown|csv|tab-separated-values)|application\/(json|octet-stream))$/.test(mime)) {
    check(data.length <= MAX_TEXT, 413, "文本附件不能超过 1 MiB。");
    const text = data.toString("utf8");
    check(Buffer.from(text).equals(data), 415, "需要 UTF-8 文本附件。");
    return textFile(name, text);
  }
  check(kind && (mime === kind.mime || mime === "application/octet-stream"), 415, "仅支持 PNG、JPEG、GIF、WebP、PDF 和 UTF-8 文本，文件类型须与内容一致。");
  if (kind.kind === "image") {
    const size = imageSize(data);
    check(size?.width > 0 && size.height > 0 && size.width <= 8000 && size.height <= 8000, 415, "无法读取图片尺寸或尺寸过大。");
    check(data.length <= 5 * MiB, 413, "单张图片不能超过 5 MiB。");
    return { name, data, ...kind, ...size };
  }
  check(data.subarray(-1024).includes("%%EOF"), 415, "PDF 不完整。");
  return { name, data, ...kind, page_count: pdfPages(data) };
}

function cookie(req, key) {
  const values = (req?.headers?.cookie || "").split(";").map((v) => v.trim()).filter((v) => v.startsWith(`${key}=`));
  return values.length === 1 ? values[0].slice(key.length + 1) : undefined;
}

export function createAttachmentApi({ org, sessionKey, json, now = Date.now }) {
  // mock 的账号 UUID 和 sessionKey 在每个实例都一样，不能单独用作文件的归属凭证。
  const secret = crypto.randomBytes(32);
  const sign = (id) => crypto.createHmac("sha256", secret).update(id).digest("hex");
  function session(req) {
    const value = cookie(req, COOKIE);
    const id = value?.split(".")[0];
    return UUID.test(id) && value === `${id}.${sign(id)}` ? id : undefined;
  }
  function cookies(req) {
    if (session(req)) return [];
    const id = crypto.randomUUID();
    return [`${COOKIE}=${id}.${sign(id)}; Path=/; Secure; HttpOnly; SameSite=Lax`];
  }
  function owner(req, organization) {
    const id = session(req);
    const headers = req.headers;
    check(organization === org && id && cookie(req, "sessionKey") === sessionKey &&
      ["org_uuid", "active_org_uuid", "lastActiveOrg"].every((name) => !cookie(req, name) || cookie(req, name) === org) &&
      (!headers["x-organization-uuid"] || headers["x-organization-uuid"] === org) &&
      !headers.authorization && !headers["x-api-key"] && headers["sec-fetch-site"] !== "cross-site", 403, "附件需要当前实例的本地登录会话。");
    return id;
  }

  const files = new Map();
  const history = new WeakMap();
  let uploading = 0;
  function reserve(entries) {
    let bytes = 0;
    for (const [id, file] of files) {
      if (now() - file.used >= MAX_AGE) files.delete(id);
      else bytes += file.data.length;
    }
    for (const file of entries) bytes += file.data.length;
    check(bytes <= MAX_STORE && files.size + entries.length <= 256, 413, "本地附件缓存已满。");
  }
  function lookup(id, user) {
    const file = files.get(id);
    check(file && file.owner === user && now() - file.used < MAX_AGE, 404, unavailable);
    return file;
  }
  function record(file) {
    const value = fileRecord(org, { ...file, file_name: file.name, file_kind: file.kind === "text" ? "blob" : file.kind, size: file.data.length });
    if (file.kind === "text") delete value.document_asset;
    return value;
  }
  function forget(conversation) {
    for (const [id, file] of files) if (file.conversation === conversation) files.delete(id);
  }

  async function handle(req, res, url, p) {
    const upload = /^\/api\/([^/]+)\/upload$/.exec(p);
    const cowork = /^\/api\/organizations\/([^/]+)\/cowork\/attachments$/.exec(p);
    const wiggle = /^\/api\/organizations\/([^/]+)\/conversations\/([^/]+)\/wiggle\/upload-file$/.exec(p);
    const asset = /^\/api\/([^/]+)\/files\/([^/]+)\/(preview|thumbnail|document)$/.exec(p);
    const contents = /^\/api\/organizations\/([^/]+)\/files\/([^/]+)\/contents$/.exec(p);
    try {
      if (upload || cowork || wiggle) {
        const user = owner(req, (upload || cowork || wiggle)[1]);
        check(req.method === "POST", 405);
        const conversation = wiggle?.[2] ?? url.searchParams.get("chat_conversation_uuid");
        check(conversation === null || UUID.test(conversation));
        check(!wiggle || !url.searchParams.has("chat_conversation_uuid"));
        check(url.searchParams.getAll("chat_conversation_uuid").length <= 1 && !url.searchParams.has("path"));
        check(uploading < 4, 429, "正在处理多个附件，请稍后再试。");
        uploading++;
        let file;
        try { file = await readUpload(req); }
        finally { uploading--; }
        reserve([file]);
        Object.assign(file, {
          file_uuid: crypto.randomUUID(), created_at: new Date(now()).toISOString(),
          used: now(), owner: user, conversation, cowork: !!cowork,
        });
        files.set(file.file_uuid, file);
        json(res, record(file));
        return true;
      }
      if (asset || contents) {
        const [, organization, id, variant] = asset || contents;
        // 项目与聊天预览共用 URL，只有已登记的聊天文件由这里处理。
        if (asset && !files.has(id) && UUID.test(id)) return false;
        check(req.method === "GET" && UUID.test(id) && !url.searchParams.has("path"), 400);
        const file = lookup(id, owner(req, organization));
        const conversations = url.searchParams.getAll("chat_conversation_uuid");
        check(!conversations.length || (conversations.length === 1 && conversations[0] === file.conversation), 404, unavailable);
        check(contents || (variant === "document" ? file.kind === "document" : file.kind === "image"), 404, unavailable);
        res.writeHead(200, {
          "content-type": file.mime, "content-length": file.data.length, "cache-control": "private, no-store",
          "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
        });
        res.end(file.data);
        return true;
      }
      if (/^\/api\/organizations\/[^/]+\/(files\/prepare-upload|conversations\/[^/]+\/wiggle\/(download-files?|delete-file))$/.test(p)) {
        throw new AttachmentError(501, "本地模式不支持远程文件系统或按路径访问文件。");
      }
      return false;
    } catch (err) { fail(json, res, err); return true; }
  }

  // 仅在返回给原会话时组装元数据，附件正文、文件 ID 和 Cookie 都不写入 conversation-state.json。
  function describe(req, conv, message) {
    const refs = history.get(message);
    if (!refs) return {};
    try {
      const path = new URL(req.url, "https://claude.ai").pathname;
      if (path.replace(/\/+$/, "") !== `/api/organizations/${org}/chat_conversations/${conv.uuid}`) return {};
      const user = owner(req, org);
      const records = [], attachments = [];
      for (const id of refs) {
        const file = lookup(id, user);
        check(file.conversation === conv.uuid);
        if (file.inline) attachments.push({ file_name: file.name, file_size: file.data.length, file_type: "text/plain", extracted_content: file.data.toString() });
        else records.push(record(file));
      }
      return { files: records, files_v2: records, attachments };
    } catch { return {}; }
  }

  function prepare(req, url, conv, body, human, prompt) {
    const messages = conv?.chat_messages || [];
    const ids = body.files?.length ? body.files : body.files_v2 ?? body.files ?? [];
    const inline = body.attachments ?? [];
    check([body.files, body.files_v2, inline].every((v) => v == null || Array.isArray(v)) &&
      [body.file_uuids, body.file_ids].every((v) => v == null || (Array.isArray(v) && !v.length)) &&
      !(body.files?.length && body.files_v2?.length), 400, "无法识别附件引用。");
    check(ids.length + inline.length <= 20, 413, "每条消息最多 20 个附件。");
    const hasNew = ids.length + inline.length > 0;
    const duplicate = messages.some((m) => m.uuid === human);
    const plain = (m) => ({ role: m.sender === "human" ? "user" : "assistant", content: m.text });
    if (!hasNew && !messages.some((m) => history.has(m))) {
      const result = messages.map(plain);
      if (!duplicate) result.push({ role: "user", content: prompt });
      return { messages: result };
    }
    const route = /^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)\/completion2?\/?$/.exec(url.pathname);
    check(route && conv && UUID.test(conv.uuid) && route[2] === conv.uuid, 400, "附件需要有效的聊天会话。");
    const user = owner(req, route[1]);
    check((!body.organization_uuid || body.organization_uuid === org) && (!body.conversation_uuid || body.conversation_uuid === conv.uuid), 403, unavailable);
    const resolve = (id) => {
      check(typeof id === "string" && UUID.test(id), 400, "需要本地附件 UUID。");
      const file = lookup(id, user);
      check(!file.inline && !file.cowork && (!file.conversation || file.conversation === conv.uuid), 404, unavailable);
      return file;
    };
    const pending = ids.map((ref) => {
      check(!ref?.path && !ref?.file_path && !ref?.url, 400, "不支持路径或 URL 附件。");
      return resolve(typeof ref === "string" ? ref : ref?.file_uuid);
    });
    const added = [];
    for (const item of inline) {
      check(item && typeof item === "object" && !item.path && !item.url && !item.file_path, 400, "不支持路径或 URL 附件。");
      if (item.file_uuid) {
        const file = resolve(item.file_uuid);
        if (!pending.includes(file)) pending.push(file);
      } else {
        const file = { ...textFile(item.file_name, item.extracted_content), inline: true, file_uuid: crypto.randomUUID(), owner: user };
        added.push(file);
        pending.push(file);
      }
    }
    check(new Set(pending).size === pending.length, 400, "附件重复。");
    check(!duplicate || !hasNew, 409, "这条消息已发送，请勿重复附加文件。");
    reserve(added);
    let bytes = 0;
    const referenced = new Set();
    function content(entries, text) {
      const blocks = entries.map((file) => {
        bytes += file.data.length;
        check(bytes <= MAX_HISTORY, 413, "当前对话的附件总量超过 16 MiB。");
        referenced.add(file);
        if (file.kind === "text") return { type: "text", text: `${file.name}\n${file.data.toString()}` };
        const source = { type: "base64", media_type: file.mime, data: file.data.toString("base64") };
        return file.kind === "document" ? { type: "document", title: file.name, source } : { type: "image", source };
      });
      if (text) blocks.push({ type: "text", text });
      return blocks;
    }
    const result = messages.map((message) => {
      const refs = history.get(message);
      if (!refs) return plain(message);
      const prior = refs.map((id) => {
        const file = lookup(id, user);
        check(file.conversation === conv.uuid, 404, unavailable);
        return file;
      });
      return { role: "user", content: content(prior, message.text) };
    });
    if (!duplicate) result.push({ role: "user", content: hasNew ? content(pending, prompt) : prompt });
    // 全部引用验证通过后才绑定，避免坏请求抢占未发送的文件。
    for (const file of referenced) { file.used = now(); file.conversation = conv.uuid; }
    for (const file of added) files.set(file.file_uuid, file);
    return { messages: result, remember(message) { if (hasNew) history.set(message, pending.map((f) => f.file_uuid)); } };
  }

  return { cookies, handle, prepare, describe, forget, readCompletion, fail: (res, err) => fail(json, res, err) };
}
