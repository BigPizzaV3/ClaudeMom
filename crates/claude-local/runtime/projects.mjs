// 项目（Projects）：Claude 账号侧的项目后端，由本地服务顶上。
//
// 登录官方账号时，项目、项目知识和项目里的对话都记在 Anthropic 那边；对话时服务端把项目指令和知识拼进提示词。
// 本地没有账号，这里自己记项目，知识正文和上传的文件放在状态文件旁边的目录里（没有状态文件时只在内存里），
// 发给上游时把指令和知识放进 system，图片和 PDF 放在第一条用户消息前面。
//
// 不做的：知识检索（RAG，客户端按上下文窗口自己算容量）、Google Drive / GitHub 同步、多人共享。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// 客户端自己也拦 30 MB（31457280）以上的文件。
const MAX_UPLOAD_BYTES = 31457280;
const MAX_DOC_CHARS = 8 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === "string" && uuidPattern.test(value);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value, max) => typeof value === "string" && value.length <= max;
const isDate = (value) => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
const now = () => new Date().toISOString();

const PERMISSIONS = [
  "chat_project:view", "chat_project:chat:view", "chat_project:chat:create",
  "chat_project:knowledge:view", "chat_project:knowledge:edit", "chat_project:settings:edit",
  "chat_project:members:manage", "chat_project:owner:manage", "chat_project:delete",
];

/** 状态文件里的一个项目是否完整。知识正文和文件内容不在这里，在文件目录里。 */
export function validProject(project) {
  return isRecord(project) && isUuid(project.uuid) && isText(project.name, 1024) &&
    isText(project.description, 65536) && isText(project.prompt_template, 1024 * 1024) &&
    typeof project.is_private === "boolean" && typeof project.is_starred === "boolean" &&
    isDate(project.created_at) && isDate(project.updated_at) &&
    (project.archived_at === null || isDate(project.archived_at)) &&
    isRecord(project.settings) &&
    // Code 面板的附加状态（通知设置、草稿、默认环境 / 模型、插件 id、client_request_id）。
    (project.channel === undefined || isRecord(project.channel) && JSON.stringify(project.channel).length <= 256 * 1024) &&
    Array.isArray(project.docs) && project.docs.length <= 5000 && project.docs.every((doc) =>
      isRecord(doc) && isUuid(doc.uuid) && isText(doc.file_name, 1024) &&
      Number.isSafeInteger(doc.content_length) && isDate(doc.created_at)) &&
    Array.isArray(project.files) && project.files.length <= 5000 && project.files.every((file) =>
      isRecord(file) && isUuid(file.file_uuid) && isText(file.file_name, 1024) &&
      ["image", "document"].includes(file.file_kind) && isText(file.mime, 256) &&
      Number.isSafeInteger(file.size) && isDate(file.created_at));
}

/** 知识正文和上传文件的存放处：有目录就落盘，没有就在内存里。 */
export function createBlobStore(dir) {
  const memory = new Map();
  const file = (id) => {
    if (!isUuid(id)) throw new Error("Invalid blob id");
    return path.join(dir, id);
  };
  return {
    put(id, data) {
      if (!dir) return void memory.set(id, Buffer.from(data));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file(id)}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, data, { mode: 0o600 });
      fs.renameSync(temporary, file(id));
    },
    get(id) {
      if (!dir) return memory.get(id) ?? null;
      try { return fs.readFileSync(file(id)); } catch { return null; }
    },
    remove(id) {
      if (!dir) return void memory.delete(id);
      try { fs.rmSync(file(id), { force: true }); } catch {}
    },
  };
}

// ── 文件解析 ─────────────────────────────────────────────────

/** multipart/form-data 里名为 `field` 的那一项：{ filename, type, data }。 */
function multipartFile(contentType, raw, field = "file") {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || "");
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  let at = raw.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (raw.toString("latin1", start, start + 2) === "--") return null;
    const headEnd = raw.indexOf("\r\n\r\n", start);
    if (headEnd < 0) return null;
    const next = raw.indexOf(boundary, headEnd + 4);
    if (next < 0) return null;
    const head = raw.toString("utf8", start, headEnd);
    const name = /content-disposition:[^\r\n]*;\s*name="([^"]*)"/i.exec(head)?.[1];
    if (name === field) {
      const encoded = /filename\*=(?:UTF-8|utf-8)''([^;\r\n]+)/.exec(head)?.[1];
      let filename = /filename="([^"]*)"/i.exec(head)?.[1] ?? "file";
      if (encoded) {
        try { filename = decodeURIComponent(encoded); } catch {}
      }
      const type = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim().toLowerCase() || "application/octet-stream";
      return { filename: path.basename(filename.replace(/\\/g, "/")) || "file", type, data: raw.subarray(headEnd + 4, next - 2) };
    }
    at = next;
  }
  return null;
}

/** zip 里的条目：名字 → 解压后的内容（只认存储和 deflate）。 */
function zipEntries(zip) {
  const END = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === END) { end = at; break; }
  }
  if (end < 0) throw new Error("not a zip archive");
  const entries = new Map();
  let total = 0;
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL) throw new Error("zip central directory is damaged");
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const localAt = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (localAt + 30 > zip.length || zip.readUInt32LE(localAt) !== LOCAL) throw new Error("zip entry is damaged");
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const data = zip.subarray(dataAt, dataAt + compressedSize);
    total += size;
    if (total > MAX_UNZIPPED_BYTES) throw new Error("zip is too large");
    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, zlib.inflateRawSync(data, { maxOutputLength: size + 1024 }));
  }
  return entries;
}

const xmlText = (value) => value
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&amp;/g, "&");

function docxText(entries) {
  const xml = entries.get("word/document.xml")?.toString("utf8");
  if (!xml) return "";
  return xmlText(xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br\/>|<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n").trim();
}

function pptxText(entries) {
  const slides = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(/\d+/.exec(a.slice(10))[0]) - Number(/\d+/.exec(b.slice(10))[0]));
  return slides.map((name, index) => {
    const xml = entries.get(name).toString("utf8");
    const paragraphs = xml.split(/<\/a:p>/).map((part) =>
      [...part.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => xmlText(m[1])).join("")).filter(Boolean);
    return `## Slide ${index + 1}\n${paragraphs.join("\n")}`;
  }).join("\n\n").trim();
}

function xlsxText(entries) {
  const shared = [...(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join("")));
  const sheets = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
  return sheets.map((name, index) => {
    const xml = entries.get(name).toString("utf8");
    const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
      [...row[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((cell) => {
        const type = /\st="([^"]+)"/.exec(cell[1])?.[1];
        const body = cell[2] ?? "";
        if (type === "inlineStr") return xmlText([...body.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join(""));
        const value = /<v>([^<]*)<\/v>/.exec(body)?.[1] ?? "";
        return type === "s" ? shared[Number(value)] ?? "" : xmlText(value);
      }).join("\t"));
    return `## Sheet ${index + 1}\n${rows.join("\n")}`;
  }).join("\n\n").trim();
}

/** 能当文本读的文件：UTF-8 解得开、没有 NUL。 */
function plainText(data) {
  const text = data.toString("utf8");
  if (text.includes("\u0000") || (text.match(/\uFFFD/g)?.length ?? 0) > text.length / 100) return null;
  return text.replace(/^\uFEFF/, "");
}

/** 文档转文本（convert_document 用）。认不出的返回 null。 */
function extractText(filename, data) {
  const extension = path.extname(filename).toLowerCase();
  try {
    if (extension === ".docx") return docxText(zipEntries(data));
    if (extension === ".pptx") return pptxText(zipEntries(data));
    if (extension === ".xlsx") return xlsxText(zipEntries(data));
  } catch {
    return null;
  }
  if (extension === ".pdf" || data.subarray(0, 5).toString("latin1") === "%PDF-") return null;
  return plainText(data);
}

/** 上传文件的种类（按文件头认）：图片或 PDF，别的返回 null。 */
function uploadKind(data) {
  const head = data.subarray(0, 12);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mime: "image/png" };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: "image", mime: "image/jpeg" };
  if (head.toString("latin1", 0, 6) === "GIF87a" || head.toString("latin1", 0, 6) === "GIF89a") return { kind: "image", mime: "image/gif" };
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return { kind: "image", mime: "image/webp" };
  if (head.toString("latin1", 0, 5) === "%PDF-") return { kind: "document", mime: "application/pdf" };
  return null;
}

/** 图片的宽高（PNG / JPEG / GIF / WebP），读不出返回 null。 */
function imageSize(data) {
  try {
    if (data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    if (data.toString("latin1", 0, 3) === "GIF") return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
    if (data.toString("latin1", 0, 4) === "RIFF") {
      const chunk = data.toString("latin1", 12, 16);
      if (chunk === "VP8X") return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
      if (chunk === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = data.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (data[0] === 0xff && data[1] === 0xd8) {
      let at = 2;
      while (at + 9 < data.length) {
        if (data[at] !== 0xff) return null;
        const marker = data[at + 1];
        const length = data.readUInt16BE(at + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
        }
        at += 2 + length;
      }
    }
  } catch {}
  return null;
}

const pdfPages = (data) => Math.max(1, data.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g)?.length ?? 0);

// ── 拼进提示词 ───────────────────────────────────────────────

const escapeXml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 把项目上下文放进一次 /v1/messages 请求：指令和文本知识进 system（带缓存标记，知识大时省钱），
 * 图片和 PDF 放在第一条用户消息的前面。没有项目上下文时原样返回。
 */
export function withProjectContext(payload, context) {
  if (!context) return payload;
  const next = { ...payload };
  if (context.system) next.system = [{ type: "text", text: context.system, cache_control: { type: "ephemeral" } }];
  if (context.blocks.length && next.messages?.length && next.messages[0].role === "user") {
    const [first, ...rest] = next.messages;
    const content = typeof first.content === "string" ? [{ type: "text", text: first.content }] : first.content;
    next.messages = [{ ...first, content: [...context.blocks, ...content] }, ...rest];
  }
  return next;
}

// ── 确认框文案 ───────────────────────────────────────────────

// 删除、归档项目的确认框正文是服务端按账号下发的 gated 文案（bootstrap.gated_messages，键是 `secret:<id>`）；
// 没有时确认按钮一直是灰的。录制模板里没有这几条，这里补上自己写的。
const PROJECT_MESSAGES = {
  "zh-Hans": {
    "secret:1lztl35": "项目会被永久删除，连同它的知识和里面的所有对话。此操作无法撤销。",
    "secret:1rdcf6l": "这 {count} 个项目会被永久删除，连同它们的知识和里面的所有对话。此操作无法撤销。",
    "secret:nwsiqa": "归档后项目不再出现在项目列表里，可以在<link>已归档的项目</link>里找到并恢复。",
    "secret:1q9omgc": "归档后这 {count} 个项目不再出现在项目列表里，可以在<link>已归档的项目</link>里找到并恢复。",
  },
  "en-US": {
    "secret:1lztl35": "This permanently deletes the project, its knowledge and all of its chats. This can’t be undone.",
    "secret:1rdcf6l": "This permanently deletes {count} projects, their knowledge and all of their chats. This can’t be undone.",
    "secret:nwsiqa": "Archived projects are hidden from your project list. You can find and restore them in <link>archived projects</link>.",
    "secret:1q9omgc": "These {count} projects will be hidden from your project list. You can find and restore them in <link>archived projects</link>.",
  },
};

/** 给 bootstrap 的 gated_messages 补上项目确认框的文案（已有的不动；打包格式的不动）。 */
export function withProjectMessages(gated) {
  if (!isRecord(gated) || gated.packed || !isRecord(gated.messages)) return gated;
  const extra = PROJECT_MESSAGES[gated.locale === "zh-Hans" ? "zh-Hans" : "en-US"];
  return { ...gated, messages: { ...extra, ...gated.messages } };
}

// ── 接口 ─────────────────────────────────────────────────────

/**
 * `projects`：uuid → 项目，由调用方持久化（改动后调 `changed`）。
 * `blobs`：createBlobStore 的结果。`account`：{ uuid, name, email }。
 * `conversations()`：全部本地会话（带 project_uuid）；`conversationRecord(conv)`：会话的 REST 形状；
 * `removeConversation(uuid)`：删掉一个会话。
 * `json` / `readBody` / `decodeJsonBody`：proxy 的响应和读请求体的工具。
 */
export function createProjectApi({ projects, blobs, account, changed, conversations, conversationRecord, removeConversation, json, readBody, decodeJsonBody, codeFilesRoot = null }) {
  const creator = () => ({ uuid: account.uuid, full_name: account.name, email_address: account.email });

  function docRecord(doc, { content = false } = {}) {
    return {
      uuid: doc.uuid,
      file_name: doc.file_name,
      content_length: doc.content_length,
      estimated_token_count: Math.ceil(doc.content_length / 4),
      created_at: doc.created_at,
      ...(content ? { content: blobs.get(doc.uuid)?.toString("utf8") ?? "" } : {}),
    };
  }

  function fileRecord(org, file) {
    const base = `/api/${org}/files/${file.file_uuid}`;
    const record = {
      file_uuid: file.file_uuid,
      uuid: file.file_uuid,
      file_name: file.file_name,
      file_kind: file.file_kind,
      created_at: file.created_at,
      size_bytes: file.size,
      success: true,
    };
    if (file.file_kind === "image") {
      const asset = (variant) => ({
        url: `${base}/${variant}`, file_variant: variant, primary_color: "ffffff",
        image_width: file.width ?? 0, image_height: file.height ?? 0,
      });
      return {
        ...record, thumbnail_url: `${base}/thumbnail`, preview_url: `${base}/preview`,
        thumbnail_asset: asset("thumbnail"), preview_asset: asset("preview"),
      };
    }
    return {
      ...record,
      document_asset: { url: `${base}/document`, file_variant: "document", page_count: file.page_count ?? 1 },
    };
  }

  function projectRecord(project) {
    return {
      uuid: project.uuid,
      name: project.name,
      description: project.description,
      prompt_template: project.prompt_template,
      is_private: project.is_private,
      is_starred: project.is_starred,
      is_starter_project: false,
      is_harmony_project: false,
      type: project.type ?? null,
      subtype: project.subtype ?? null,
      creator: creator(),
      created_at: project.created_at,
      updated_at: project.updated_at,
      archived_at: project.archived_at,
      archiver: project.archived_at ? creator() : null,
      settings: project.settings,
      permissions: PERMISSIONS,
      has_sync_sources: false,
      memory_general_enabled: project.memory_general_enabled ?? true,
      docs_count: project.docs.length,
      files_count: project.files.length,
    };
  }

  const lastActivity = (project) => conversations()
    .filter((conv) => conv.project_uuid === project.uuid)
    .reduce((latest, conv) => (conv.updated_at > latest ? conv.updated_at : latest), project.updated_at);

  /** 按列表接口的查询参数筛选、排序、分页。 */
  function listed(params) {
    let rows = [...projects.values()];
    const uuids = params.getAll("uuids").map((id) => getProject(id)?.uuid ?? id);
    if (uuids.length) rows = rows.filter((project) => uuids.includes(project.uuid));
    const archived = params.get("is_archived");
    if (archived === "true") rows = rows.filter((project) => project.archived_at);
    else if (!uuids.length) rows = rows.filter((project) => !project.archived_at);
    if (params.get("starred") === "true") rows = rows.filter((project) => project.is_starred);
    if (params.get("starred") === "false") rows = rows.filter((project) => !project.is_starred);
    const type = params.get("type");
    if (type) rows = rows.filter((project) => (project.type ?? "") === type);
    // 只有自己一个人：「别人分享给我」「组织共享」这些都是空的。
    const filter = params.get("filter") ?? params.get("creator_filter");
    if (filter && /shared_with_me|not_creator|shared_with_org/.test(filter)) rows = [];
    const query = (params.get("searchQuery") ?? params.get("search") ?? "").trim().toLowerCase();
    if (query) rows = rows.filter((project) => `${project.name}\n${project.description}`.toLowerCase().includes(query));
    const order = params.get("order_by") ?? "latest_activity";
    const key = order === "created_at" ? (project) => project.created_at
      : order === "name" ? null : lastActivity;
    rows.sort(key ? (a, b) => key(b).localeCompare(key(a)) : (a, b) => a.name.localeCompare(b.name));
    const total = rows.length;
    const offset = Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0);
    const limit = Math.min(1000, Math.max(1, Number.parseInt(params.get("limit") ?? "1000", 10) || 1000));
    const page = rows.slice(offset, offset + limit).map(projectRecord);
    return { page, total, offset, limit, has_more: offset + limit < total };
  }

  // 和 validProject 的上限一致：超了的话下次启动整份状态会被当成损坏。
  function update(project, body) {
    if (typeof body.name === "string" && body.name.trim()) project.name = body.name.trim().slice(0, 1024);
    if (typeof body.description === "string") project.description = body.description.slice(0, 65536);
    if (typeof body.prompt_template === "string") project.prompt_template = body.prompt_template.slice(0, 1024 * 1024);
    for (const key of ["is_private", "is_starred", "memory_general_enabled"]) {
      if (typeof body[key] === "boolean") project[key] = body[key];
    }
    if (typeof body.is_archived === "boolean") project.archived_at = body.is_archived ? now() : null;
    if (body.archived_at === null) project.archived_at = null;
    if (isRecord(body.settings)) project.settings = { ...project.settings, ...body.settings };
    project.updated_at = now();
  }

  function addDoc(project, fileName, content) {
    const doc = {
      uuid: crypto.randomUUID(),
      file_name: String(fileName || "untitled.txt").slice(0, 1024),
      content_length: content.length,
      created_at: now(),
    };
    blobs.put(doc.uuid, Buffer.from(content, "utf8"));
    project.docs.unshift(doc);
    project.updated_at = now();
    return doc;
  }

  function removeKnowledge(project, ids) {
    const gone = new Set(ids);
    for (const doc of project.docs) if (gone.has(doc.uuid)) blobs.remove(doc.uuid);
    for (const file of project.files) if (gone.has(file.file_uuid)) blobs.remove(file.file_uuid);
    project.docs = project.docs.filter((doc) => !gone.has(doc.uuid));
    project.files = project.files.filter((file) => !gone.has(file.file_uuid));
    project.updated_at = now();
  }

  function deleteProject(project) {
    removeKnowledge(project, [...project.docs.map((doc) => doc.uuid), ...project.files.map((file) => file.file_uuid)]);
    for (const conv of conversations()) {
      if (conv.project_uuid === project.uuid) removeConversation(conv.uuid);
    }
    projects.delete(project.uuid);
  }

  const notFound = (res) => json(res, {
    type: "error", error: { type: "not_found_error", message: "Project not found", details: { error_code: "project_not_found" } },
  }, 404);

  const idsFrom = (body) => [body.doc_uuids, body.file_uuids, body.uuids, body.document_uuids]
    .find(Array.isArray)?.filter((id) => typeof id === "string") ?? [];

  /** 读上传的文件，超过上限就回 413。 */
  function readUpload(req, res, done) {
    const chunks = [];
    let size = 0;
    let refused = false;
    req.on("data", (chunk) => {
      if (refused) return;
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES + 64 * 1024) {
        refused = true;
        json(res, { type: "error", error: { type: "invalid_request_error", message: "File too large", details: { error_code: "file_too_large" } } }, 413);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (refused) return;
      const file = multipartFile(req.headers["content-type"], Buffer.concat(chunks));
      if (!file) return json(res, { type: "error", error: { type: "invalid_request_error", message: "No file in the upload" } }, 400);
      done(file);
    });
  }

  const unsupported = (res) => json(res, {
    type: "error",
    error: { type: "invalid_request_error", message: "Could not extract text from this file", details: { error_code: "extraction_failed" } },
  }, 422);

  /** 处理了返回 true。`p` 是去掉末尾斜杠的路径。 */
  function handle(req, res, url, p) {
    const method = req.method;
    const orgRoute = /^\/api\/organizations\/([^/]+)\/(.+)$/.exec(p);
    const fileRoute = /^\/api\/([^/]+)\/files\/([0-9a-f-]{36})\/(preview|thumbnail|document)$/.exec(p);

    // 项目文件的内容（知识面板的缩略图、预览）。
    if (fileRoute && method === "GET") {
      for (const project of projects.values()) {
        const file = project.files.find((entry) => entry.file_uuid === fileRoute[2]);
        if (!file) continue;
        const data = blobs.get(file.file_uuid);
        if (!data) break;
        res.writeHead(200, { "content-type": file.mime, "content-length": data.length, "cache-control": "private, max-age=3600" });
        res.end(data);
        return true;
      }
      notFound(res);
      return true;
    }
    if (!orgRoute) return false;
    const [, org, route] = orgRoute;

    if (method === "POST" && route === "convert_document") {
      readUpload(req, res, (file) => {
        const text = extractText(file.filename, file.data);
        if (!text) return unsupported(res);
        json(res, { file_name: file.filename, file_size: file.data.length, file_type: file.type, extracted_content: text.slice(0, MAX_DOC_CHARS) });
      });
      return true;
    }

    // 把会话移进 / 移出项目（新路径 chat_conversations/move_many 与旧路径 projects/move_conversations 共用）。
    if (method === "POST" && (route === "chat_conversations/move_many" || route === "projects/move_conversations")) {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const requested = typeof body.project_uuid === "string" && body.project_uuid ? body.project_uuid : null;
        // 会话里记的永远是内部 uuid；Code 面板传进来的 chan_ id 先换算。
        const target = requested === null ? null : getProject(requested)?.uuid ?? null;
        if (requested !== null && target === null) return notFound(res);
        const ids = new Set(Array.isArray(body.conversation_uuids) ? body.conversation_uuids : []);
        const moved = [];
        for (const conv of conversations()) {
          if (!ids.has(conv.uuid)) continue;
          conv.project_uuid = target;
          moved.push(conv.uuid);
        }
        changed();
        json(res, { moved, failed: [...ids].filter((id) => !moved.includes(id)).map((uuid) => ({ uuid, reason: "not_found" })) });
      });
      return true;
    }

    if (route === "projects/request_haystack" && method === "POST") {
      return readBody(req, () => json(res, {})), true;
    }

    if (route === "projects/count" && method === "GET") {
      json(res, { count: [...projects.values()].filter((project) => !project.archived_at).length });
      return true;
    }
    if (route === "projects" || route === "projects_v2") {
      if (method === "POST" && route === "projects") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
          }
          const at = now();
          const project = {
            uuid: crypto.randomUUID(),
            name,
            description: "",
            prompt_template: "",
            is_private: body.is_private !== false,
            is_starred: body.is_starred === true,
            type: typeof body.type === "string" ? body.type.slice(0, 64) : null,
            subtype: typeof body.subtype === "string" ? body.subtype.slice(0, 64) : null,
            created_at: at,
            updated_at: at,
            archived_at: null,
            settings: {},
            docs: [],
            files: [],
          };
          update(project, { description: body.description, prompt_template: body.prompt_template });
          projects.set(project.uuid, project);
          changed();
          json(res, projectRecord(project), 201);
        });
        return true;
      }
      if (method !== "GET") return false;
      const list = listed(url.searchParams);
      if (route === "projects_v2") {
        json(res, {
          data: list.page,
          pagination: { has_more: list.has_more, limit: list.limit, offset: list.offset, total: list.total },
          has_archived: [...projects.values()].some((project) => project.archived_at),
        });
      } else if (url.searchParams.get("with_own_projects") === "true") {
        json(res, { starred: list.page.filter((project) => project.is_starred), own: list.page });
      } else {
        json(res, list.page);
      }
      return true;
    }

    const match = /^projects\/([^/]+)(?:\/(.+))?$/.exec(route);
    if (!match) return false;
    const project = getProject(match[1]);
    const sub = match[2] ?? "";
    if (!project) {
      // 不认识的项目：列表类回空页，别的回 404。
      if (method === "GET" && /^conversations(_v2)?$/.test(sub)) {
        json(res, sub === "conversations" ? [] : { data: [], pagination: { has_more: false, limit: 30, offset: 0, total: 0 } });
      } else {
        notFound(res);
      }
      return true;
    }

    if (sub === "") {
      if (method === "GET") return json(res, projectRecord(project)), true;
      if (method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          update(project, decodeJsonBody(req, raw));
          changed();
          json(res, projectRecord(project));
        });
        return true;
      }
      if (method === "DELETE") {
        deleteProject(project);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      return false;
    }

    if (sub === "conversations" || sub === "conversations_v2") {
      const rows = conversations()
        .filter((conv) => conv.project_uuid === project.uuid)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
        .map(conversationRecord);
      if (sub === "conversations") return json(res, rows), true;
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
      const limit = Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "30", 10) || 30);
      json(res, {
        data: rows.slice(offset, offset + limit),
        pagination: { has_more: offset + limit < rows.length, limit, offset, total: rows.length },
      });
      return true;
    }

    if (sub === "docs") {
      if (method === "GET") {
        const compact = url.searchParams.get("compact") === "true";
        return json(res, project.docs.map((doc) => docRecord(doc, { content: !compact }))), true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (typeof body.content !== "string" || body.content.length > MAX_DOC_CHARS) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Document content is required" } }, 400);
          }
          const doc = addDoc(project, body.file_name, body.content);
          changed();
          json(res, docRecord(doc, { content: true }), 201);
        });
        return true;
      }
      return false;
    }
    if ((sub === "docs/delete_many" || sub === "files/delete_many") && method === "POST") {
      readBody(req, (raw) => {
        const ids = idsFrom(decodeJsonBody(req, raw));
        removeKnowledge(project, ids);
        changed();
        json(res, { deleted: ids, failed: [] });
      });
      return true;
    }
    const docMatch = /^docs\/([0-9a-f-]{36})$/.exec(sub);
    if (docMatch) {
      const doc = project.docs.find((entry) => entry.uuid === docMatch[1]);
      if (!doc) return notFound(res), true;
      if (method === "GET") return json(res, docRecord(doc, { content: true })), true;
      if (method === "DELETE") {
        removeKnowledge(project, [doc.uuid]);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      if (method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (typeof body.file_name === "string" && body.file_name.trim()) doc.file_name = body.file_name.trim().slice(0, 1024);
          if (typeof body.content === "string" && body.content.length <= MAX_DOC_CHARS) {
            blobs.put(doc.uuid, Buffer.from(body.content, "utf8"));
            doc.content_length = body.content.length;
          }
          project.updated_at = now();
          changed();
          json(res, docRecord(doc, { content: true }));
        });
        return true;
      }
      return false;
    }

    if (sub === "files" && method === "GET") return json(res, project.files.map((file) => fileRecord(org, file))), true;
    const fileMatch = /^files\/([0-9a-f-]{36})$/.exec(sub);
    if (fileMatch) {
      const file = project.files.find((entry) => entry.file_uuid === fileMatch[1]);
      if (!file) return notFound(res), true;
      if (method === "GET") return json(res, fileRecord(org, file)), true;
      if (method === "DELETE") {
        removeKnowledge(project, [file.file_uuid]);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      return false;
    }
    if (sub === "upload" && method === "POST") {
      readUpload(req, res, (upload) => {
        // 客户端只把图片和 PDF 传到这里：Office 文档走 convert_document，纯文本自己读了按文档提交。
        const kind = uploadKind(upload.data);
        if (!kind) {
          return json(res, {
            type: "error", error: { type: "invalid_request_error", message: "Only images and PDF files can be uploaded", details: { error_code: "invalid_file_type" } },
          }, 400);
        }
        const file = {
          file_uuid: crypto.randomUUID(),
          file_name: upload.filename.slice(0, 1024),
          file_kind: kind.kind,
          mime: kind.mime,
          size: upload.data.length,
          created_at: now(),
          ...(kind.kind === "image" ? imageSize(upload.data) ?? {} : { page_count: pdfPages(upload.data) }),
        };
        blobs.put(file.file_uuid, upload.data);
        project.files.unshift(file);
        project.updated_at = now();
        changed();
        json(res, fileRecord(org, file));
      });
      return true;
    }

    if (method === "GET" && (sub === "syncs" || sub === "sync")) return json(res, []), true;
    if (method === "POST" && sub === "sync") return json(res, { type: "error", error: { type: "invalid_request_error", message: "本地模式不支持同步来源" } }, 400), true;
    if (method === "GET" && sub === "kb/stats") {
      const size = project.docs.reduce((sum, doc) => sum + doc.content_length, 0);
      return json(res, { knowledge_size: size, use_project_knowledge_search: false }), true;
    }
    if (sub === "settings") {
      if (method === "GET") return json(res, project.settings), true;
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        if (isRecord(body)) project.settings = { ...project.settings, ...body };
        project.updated_at = now();
        changed();
        json(res, project.settings);
      });
      return true;
    }
    // 只有自己一个人：成员就是自己，权限全开。
    if (method === "GET" && sub === "accounts") {
      return json(res, [{ account: creator(), role: "owner", created_at: project.created_at }]), true;
    }
    if (method === "GET" && sub === "permissions") return json(res, { permissions: PERMISSIONS }), true;
    if (method === "GET" && sub === "roles") {
      return json(res, { account_assignments: [], group_assignments: [], org_role_assignments: {}, org_assignment: null }), true;
    }
    if (method === "GET" && sub === "activity_v2") {
      return json(res, { data: [], pagination: { has_more: false, limit: 30, offset: 0, total: 0 } }), true;
    }
    if (method === "POST" && sub === "report") return readBody(req, () => json(res, { ok: true })), true;
    return false;
  }

  // ── Code 面板（6.x）的 Projects：/v1/code/channels* ─────────────
  //
  // 原版（Claude Desktop 18.35363.2 自带的 ion 页面）把 Code 面板里的「项目」叫 channel：
  //   · 列表  GET  /v1/code/channels?scope=joined|all|space&include_members&include_archived
  //           &include_needs_attention_thread_count&template&limit&cursor  → { data, next_cursor }
  //   · 详情  GET  /v1/code/channels/:id            → { channel }
  //   · 新建  POST /v1/code/channels                → { channel, already_created }
  //   · 改删  PATCH / DELETE /v1/code/channels/:id  → { channel } / 204
  //   · 归档  POST /:id/archive、/:id/unarchive、/:id/join、/:id/leave、/:id/mark_read
  //   · 项目页启动时还会读：timeline、threads/:id、messages、draft、membership、members、config、
  //     headroom、usage、files/usage、pull_requests、custom_views、home_sections、plugins、routines、
  //     attachments，以及两条 SSE：/v1/code/channels/stream 和 /:id/messages/stream。
  //   · 项目文件：files:list / files:write / files:open / files:mkdir / files:move / files:delete。
  //
  // 原版对 id 的格式很挑：路由样例是 /code/project/chan_\w{1,120}，桌面壳和主进程用
  // /^chan_[A-Za-z0-9_-]{1,120}$/（桌面壳还要求 16 位以上纯字母数字），在线状态、记忆迁移、
  // 连接器绑定都先判 `startsWith("chan_")`。所以对外一律用 chan_<uuid 去横线>，内部仍按 uuid 存。

  /** 对外的 channel id：chan_ + 去掉横线的项目 uuid（32 位十六进制，满足原版两种正则）。 */
  function channelIdOf(uuid) {
    return `chan_${String(uuid).replace(/-/g, "").toLowerCase()}`;
  }

  /** channel id 或项目 uuid → 项目 uuid；认不出返回 null。 */
  function resolveId(id) {
    if (typeof id !== "string" || !id) return null;
    if (isUuid(id)) return projects.has(id) ? id : (projects.has(id.toLowerCase()) ? id.toLowerCase() : id);
    const hex = /^chan_([0-9a-f]{32})$/i.exec(id)?.[1];
    if (!hex) return null;
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toLowerCase();
    return uuid;
  }

  function getProject(id) {
    const uuid = resolveId(id);
    return uuid ? projects.get(uuid) ?? projects.get(String(id)) ?? null : null;
  }

  /** 项目上的 Code 面板附加状态（通知设置、草稿、默认环境/模型、插件、未读）。 */
  function channelState(project) {
    if (!isRecord(project.channel)) project.channel = {};
    return project.channel;
  }

  const OWN_SETTING_KEYS = ["default_environment_id", "default_model", "channel_session_model", "effort_level"];
  const OWN_SETTING_CLEARS = {
    clear_default_environment_id: "default_environment_id",
    clear_default_model: "default_model",
    clear_default_channel_session_model: "channel_session_model",
  };

  function applySettings(current, patch) {
    const next = { ...(isRecord(current) ? current : {}) };
    for (const key of OWN_SETTING_KEYS) {
      if (typeof patch[key] === "string") next[key] = patch[key].slice(0, 256);
      else if (patch[key] === null) delete next[key];
    }
    for (const [flag, key] of Object.entries(OWN_SETTING_CLEARS)) if (patch[flag] === true) delete next[key];
    return next;
  }

  const DEFAULT_NOTIFY = { muted: false, muted_kinds: [] };
  const notifySettings = (state) => (isRecord(state.notify_settings)
    ? { muted: state.notify_settings.muted === true, muted_kinds: Array.isArray(state.notify_settings.muted_kinds) ? state.notify_settings.muted_kinds.filter((kind) => typeof kind === "string").slice(0, 32) : [] }
    : { ...DEFAULT_NOTIFY });

  function membershipView(project) {
    const state = channelState(project);
    return {
      account_id: account.uuid,
      role: "owner",
      joined_at: project.created_at,
      notify_level: "all",
      notify_settings: notifySettings(state),
    };
  }

  const memberRow = () => ({ account_id: account.uuid, role: "owner", joined_at: now(), through_group: false });

  /** channel 行：字段名按原版页面读的那一套（archived_at / membership / last_activity_at / stats …）。 */
  function channelView(project) {
    const state = channelState(project);
    const id = channelIdOf(project.uuid);
    const own = isRecord(state.own_settings) ? state.own_settings : {};
    return {
      id,
      channel_id: id,
      project_uuid: project.uuid,
      name: project.name,
      visibility: project.is_private ? "private" : "public",
      is_private: project.is_private !== false,
      topic: project.description || "",
      description: project.description || "",
      icon: project.settings?.channel_icon ?? null,
      color: project.settings?.channel_color ?? null,
      archived: Boolean(project.archived_at),
      is_archived: Boolean(project.archived_at),
      archived_at: project.archived_at ?? null,
      disabled_at: null,
      disabled_by_plan: false,
      paused: false,
      paused_at: null,
      created_at: project.created_at,
      updated_at: project.updated_at,
      last_activity_at: lastActivity(project),
      last_message_at: typeof state.last_message_at === "string" ? state.last_message_at : null,
      creator: creator(),
      created_by_account_id: account.uuid,
      caller_relations: ["owner"],
      caller_through_group: false,
      caller_own_project: true,
      membership: membershipView(project),
      members: [{ ...memberRow(), joined_at: project.created_at }],
      members_truncated: false,
      member_count: 1,
      group_count: 0,
      context_sources: [],
      unavailable_actions: [],
      space_id: null,
      has_unread: false,
      unread_count: 0,
      needs_attention_thread_count: 0,
      tasks_enabled: false,
      tasks_multiplayer: false,
      template: null,
      stats: { session_count: conversations().filter((conv) => conv.project_uuid === project.uuid).length },
      private_chat_features: [],
      system_prompt_addendum: project.prompt_template || "",
      memory_enabled: true,
      default_environment_id: own.default_environment_id ?? null,
      default_model: own.default_model ?? null,
      channel_session_model: own.channel_session_model ?? null,
    };
  }

  /** 原版错误信封：reason 走 error.reason，资源类型走 error.resource_type（404 + channel 会让页面把项目摘掉）。 */
  // json() 没有返回值：这几个辅助函数统一回 true，表示「这个请求已经应答」。
  const refuse = (res, reason, message, code = 400) => (json(res, {
    type: "error",
    error: { type: code === 404 ? "not_found_error" : "invalid_request_error", message, reason },
  }, code), true);
  const channelGone = (res) => (json(res, {
    type: "error",
    error: { type: "not_found_error", message: "Project not found", reason: "channel_not_found", resource_type: "channel" },
  }, 404), true);
  const resourceGone = (res, resourceType) => (json(res, {
    type: "error",
    error: { type: "not_found_error", message: "Not found", reason: `${resourceType}_not_found`, resource_type: resourceType },
  }, 404), true);
  const emptyPage = () => ({ data: [], items: [], threads: [], next_cursor: null, has_more: false, cursor: null });

  /** SSE：页面只要求 content-type 是 text/event-stream，认 caught_up 事件，其余靠心跳保活。 */
  function streamEvents(res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("event: caught_up\ndata: {}\n\n");
    const timer = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch { /* 连接已断，close 里清理 */ }
    }, 20000);
    timer.unref?.();
    const end = () => { clearInterval(timer); try { res.end(); } catch { /* 已结束 */ } };
    res.on("close", end);
    res.on("error", end);
    return true;
  }

  /** 项目文件（Code 面板的「文件」页）：每个项目一个目录，路径一律相对项目根。 */
  function createCodeFiles(root) {
    if (!root) return null;
    const MAX_FILE_BYTES = 32 * 1024 * 1024;
    const MAX_ENTRIES = 5000;
    const base = (project) => path.join(root, project.uuid);
    const resolve = (project, rel, { allowRoot = false } = {}) => {
      if (typeof rel !== "string") return null;
      const cleaned = rel.replace(/\\/g, "/");
      // 路径必须是项目内的相对路径：绝对路径直接拒绝（不是把它当相对路径用）。
      if (cleaned.startsWith("/")) return null;
      if (cleaned === "") return allowRoot ? { rel: "", full: base(project) } : null;
      const normalized = path.posix.normalize(cleaned);
      const segments = normalized.split("/");
      if (path.posix.isAbsolute(normalized) || normalized === "." || normalized.startsWith("..") ||
        segments.some((part) => part === "" || part === "." || part === "..")) return null;
      const full = path.join(base(project), ...segments);
      if (full !== base(project) && !full.startsWith(base(project) + path.sep)) return null;
      return { rel: normalized, full };
    };
    const entryOf = (rel, full) => {
      const stat = fs.statSync(full);
      return {
        path: rel,
        is_directory: stat.isDirectory(),
        size_bytes: stat.isDirectory() ? 0 : stat.size,
        created_at: new Date(stat.mtimeMs).toISOString(),
      };
    };
    const walk = (dir, rel, recursive, out) => {
      if (out.length >= MAX_ENTRIES) return;
      let names;
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const item of names) {
        if (out.length >= MAX_ENTRIES) return;
        const childRel = rel ? `${rel}/${item.name}` : item.name;
        const childFull = path.join(dir, item.name);
        let stat;
        try { stat = fs.statSync(childFull); } catch { continue; }
        const isDirectory = stat.isDirectory();
        out.push({ path: childRel, is_directory: isDirectory, size_bytes: isDirectory ? 0 : stat.size, created_at: new Date(stat.mtimeMs).toISOString() });
        if (isDirectory && recursive) walk(childFull, childRel, recursive, out);
      }
    };
    return {
      list(project, relPath, { recursive = false, limit = 500 } = {}) {
        const dir = resolve(project, relPath ?? "", { allowRoot: true });
        if (!dir) return { error: "invalid_path" };
        let stat;
        try { stat = fs.statSync(dir.full); } catch { return { entries: [], cursor: null }; }
        if (!stat.isDirectory()) return { error: "not_a_directory" };
        const entries = [];
        walk(dir.full, dir.rel, recursive === true, entries);
        const capped = Math.min(Math.max(1, Number(limit) || 500), MAX_ENTRIES);
        return { entries: entries.slice(0, capped), cursor: null };
      },
      write(project, files) {
        if (!Array.isArray(files) || files.length === 0 || files.length > 100) return { error: "batch_size_out_of_range" };
        const results = [];
        for (const file of files) {
          const target = resolve(project, file?.path);
          if (!target) { results.push({ error_reason: "invalid_path" }); continue; }
          let data;
          try { data = Buffer.from(String(file?.content ?? ""), "base64"); } catch { results.push({ error_reason: "write_failed" }); continue; }
          if (data.length > MAX_FILE_BYTES) { results.push({ error_reason: "file_too_large" }); continue; }
          if (file?.overwrite !== true && fs.existsSync(target.full)) { results.push({ error_reason: "exists" }); continue; }
          try {
            fs.mkdirSync(path.dirname(target.full), { recursive: true, mode: 0o700 });
            fs.writeFileSync(target.full, data, { mode: 0o600 });
            results.push({ entry: entryOf(target.rel, target.full), error_reason: "" });
          } catch { results.push({ error_reason: "write_failed" }); }
        }
        return { results };
      },
      open(project, rel, { offset, length } = {}) {
        const target = resolve(project, rel);
        if (!target) return { error: "invalid_path" };
        let stat;
        try { stat = fs.statSync(target.full); } catch { return { error: "not_found" }; }
        if (!stat.isFile()) return { error: "not_found" };
        const total = stat.size;
        const start = Number.isSafeInteger(offset) && offset >= 0 ? Math.min(offset, total) : 0;
        const want = Number.isSafeInteger(length) && length >= 0 ? Math.min(length, total - start) : total - start;
        let chunk = Buffer.alloc(0);
        try {
          const handle = fs.openSync(target.full, "r");
          try {
            chunk = Buffer.alloc(want);
            const read = fs.readSync(handle, chunk, 0, want, start);
            if (read < want) chunk = chunk.subarray(0, read);
          } finally { fs.closeSync(handle); }
        } catch { return { error: "read_failed" }; }
        return {
          type: "download",
          path: target.rel,
          data: chunk.toString("base64"),
          size_bytes: total,
          content_revision: `${total}:${Math.trunc(stat.mtimeMs)}`,
        };
      },
      mkdir(project, rel) {
        const target = resolve(project, rel);
        if (!target) return { error: "invalid_path" };
        if (fs.existsSync(target.full)) return { error: "exists" };
        try { fs.mkdirSync(target.full, { recursive: true, mode: 0o700 }); } catch { return { error: "write_failed" }; }
        return { entry: entryOf(target.rel, target.full) };
      },
      move(project, from, to) {
        const source = resolve(project, from);
        const destination = resolve(project, to);
        if (!source || !destination) return { error: "invalid_path" };
        if (!fs.existsSync(source.full)) return { error: "not_found" };
        if (fs.existsSync(destination.full)) return { error: "exists" };
        try {
          fs.mkdirSync(path.dirname(destination.full), { recursive: true, mode: 0o700 });
          fs.renameSync(source.full, destination.full);
        } catch { return { error: "write_failed" }; }
        return { entry: entryOf(destination.rel, destination.full) };
      },
      remove(project, rel, recursive) {
        const target = resolve(project, rel);
        if (!target) return { error: "invalid_path" };
        let stat;
        try { stat = fs.statSync(target.full); } catch { return { error: "not_found" }; }
        try {
          if (stat.isDirectory()) {
            if (recursive !== true && fs.readdirSync(target.full).length > 0) return { error: "not_empty" };
            fs.rmSync(target.full, { recursive: true, force: true });
          } else {
            fs.rmSync(target.full, { force: true });
          }
        } catch { return { error: "write_failed" }; }
        return { deleted: target.rel };
      },
      removeAll(project) {
        try { fs.rmSync(base(project), { recursive: true, force: true }); } catch { /* 目录不存在 */ }
      },
    };
  }

  const codeFiles = createCodeFiles(codeFilesRoot);

  const filesUnavailable = (res) => refuse(res, "project_files_disabled", "本地模式没有项目文件目录（没有状态文件）", 501);

  /**
   * Code 面板（6.x）的 Projects 接口 `/v1/code/channels*`。
   * 与 Chat Projects 共用同一份 `projects` 存储和 `deleteProject` 清理逻辑，
   * 不会出现双份存储或删项目残留知识文件 / 悬空会话引用的问题。
   */
  function handleChannels(req, res, url, p) {
    const match = /^\/v1\/code\/channels(?:\/([^/]+))?((?:\/.*)?)$/.exec(p);
    if (!match) return false;
    const method = req.method;
    let rawId = null;
    if (match[1]) {
      try { rawId = decodeURIComponent(match[1]); } catch { return channelGone(res), true; }
    }
    const sub = match[2] || "";

    // ── 不带项目 id 的接口 ──
    if (rawId === "stream") return method === "GET" ? streamEvents(res) : false;
    if (rawId === "thread_import_check") {
      // 把 Chat 会话搬进 Code 项目：原版 400 + reason=thread_import_check_disabled 时页面显示「不可用」。
      return method === "POST"
        ? (readBody(req, () => refuse(res, "thread_import_check_disabled", "本地模式不支持把会话搬进 Code 项目")), true)
        : false;
    }
    if (rawId === "thread_import_report") return method === "POST" ? (readBody(req, () => json(res, {})), true) : false;

    if (!rawId) {
      if (sub) return refuse(res, "unsupported_endpoint", `Unsupported channels endpoint: ${sub}`, 404), true;
      if (method === "GET") {
        const params = url.searchParams;
        const scope = params.get("scope") ?? "joined";
        const includeArchived = params.get("include_archived") === "true";
        const template = params.get("template");
        // 本地没有空间（space）和项目模板，这两种 scope 直接空列表。
        let rows = scope === "space" || template
          ? []
          : [...projects.values()].filter((project) => includeArchived || !project.archived_at);
        rows.sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)));
        const limit = Math.min(200, Math.max(1, Number.parseInt(params.get("limit") ?? "200", 10) || 200));
        const cursor = Math.max(0, Number.parseInt(params.get("cursor") ?? "0", 10) || 0);
        const page = rows.slice(cursor, cursor + limit).map(channelView);
        const next = cursor + limit < rows.length ? String(cursor + limit) : null;
        json(res, { data: page, channels: page, items: page, next_cursor: next, has_more: next !== null });
        return true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
          }
          // 原版支持 client_request_id 幂等：同一个 key 再建一次返回 already_created。
          const requestId = typeof body.client_request_id === "string" ? body.client_request_id.slice(0, 128) : null;
          if (requestId) {
            for (const existing of projects.values()) {
              if (channelState(existing).client_request_id === requestId) {
                return json(res, { channel: channelView(existing), already_created: true });
              }
            }
          }
          const at = now();
          const settings = {};
          if (typeof body.icon === "string" && body.icon.length <= 64) settings.channel_icon = body.icon;
          if (typeof body.color === "string" && body.color.length <= 64) settings.channel_color = body.color;
          const project = {
            uuid: crypto.randomUUID(),
            name,
            description: "",
            prompt_template: "",
            is_private: body.visibility !== "public" && body.visibility !== "space" && body.visibility !== "members_only",
            is_starred: false,
            type: null,
            subtype: null,
            created_at: at,
            updated_at: at,
            archived_at: null,
            settings,
            docs: [],
            files: [],
          };
          const topic = typeof body.topic === "string" ? body.topic : body.description;
          update(project, {
            description: topic,
            prompt_template: typeof body.system_prompt_addendum === "string" ? body.system_prompt_addendum : undefined,
          });
          const state = channelState(project);
          if (requestId) state.client_request_id = requestId;
          if (typeof body.creation_source === "string") state.creation_source = body.creation_source.slice(0, 64);
          if (typeof body.default_environment_id === "string") {
            state.own_settings = applySettings(state.own_settings, { default_environment_id: body.default_environment_id });
          }
          projects.set(project.uuid, project);
          changed();
          json(res, { channel: channelView(project), already_created: false }, 201);
        });
        return true;
      }
      return false;
    }

    const id = channelIdOf(resolveId(rawId) ?? rawId);
    const project = getProject(rawId);

    // 项目页启动时无条件会开的 SSE：/channels/:id/messages/stream。
    if (sub === "/messages/stream") return method === "GET" ? streamEvents(res) : false;

    // 项目不存在：列表类回空页，别的回 404（带 resource_type=channel，页面会把它从缓存里摘掉）。
    if (!project) {
      if (method === "GET" && /^\/(timeline|threads|messages|attachments)$/.test(sub)) return json(res, emptyPage()), true;
      return channelGone(res), true;
    }

    const state = channelState(project);

    // ── 项目本体 ──
    if (sub === "") {
      if (method === "GET") {
        const view = channelView(project);
        return json(res, { ...view, channel: view }), true;
      }
      if (method === "PATCH" || method === "PUT") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (body.name !== undefined) {
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
            if (!name) {
              return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
            }
            project.name = name;
          }
          const description = typeof body.topic === "string" ? body.topic : body.description;
          const patch = {
            ...(typeof description === "string" ? { description } : {}),
            ...(body.visibility !== undefined ? { is_private: body.visibility !== "public" && body.visibility !== "space" && body.visibility !== "members_only" } : {}),
            ...(typeof body.system_prompt_addendum === "string" ? { prompt_template: body.system_prompt_addendum } : {}),
            ...(typeof body.is_archived === "boolean" ? { is_archived: body.is_archived } : {}),
          };
          if (body.icon !== undefined) {
            project.settings = { ...project.settings, channel_icon: typeof body.icon === "string" ? body.icon.slice(0, 64) : null };
          }
          if (body.color !== undefined) {
            project.settings = { ...project.settings, channel_color: typeof body.color === "string" ? body.color.slice(0, 64) : null };
          }
          if (isRecord(body.own_settings)) state.own_settings = applySettings(state.own_settings, body.own_settings);
          update(project, patch);
          changed();
          json(res, { channel: channelView(project) });
        });
        return true;
      }
      if (method === "DELETE") {
        deleteProject(project);
        codeFiles?.removeAll(project);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      return false;
    }

    // ── 归档 / 加入 / 退出 / 已读 / 在线状态 ──
    if (sub === "/archive" || sub === "/unarchive") {
      if (method !== "POST") return false;
      return readBody(req, () => {
        project.archived_at = sub === "/archive" ? now() : null;
        if (sub === "/archive") project.is_starred = false;
        project.updated_at = now();
        changed();
        json(res, { channel: channelView(project) });
      }), true;
    }
    if (sub === "/join") {
      return method === "POST" ? (readBody(req, () => json(res, { channel: channelView(project) })), true) : false;
    }
    if (sub === "/leave") {
      // 只有自己一个人，owner 不能退出（退出等于删项目，页面会另外走删除确认）。
      return method === "POST"
        ? (readBody(req, () => refuse(res, "owner_cannot_leave", "本地模式只有你一个人，不能退出项目；删除项目请用「删除」。")), true)
        : false;
    }
    if (sub === "/mark_read") {
      return method === "POST" ? (readBody(req, () => { state.last_read_at = now(); changed(); json(res, {}); }), true) : false;
    }
    if (sub === "/client/presence") {
      return method === "POST" ? (readBody(req, () => json(res, {})), true) : false;
    }

    // ── 成员与通知设置 ──
    if (sub === "/membership") {
      if (method === "GET") return json(res, { membership: membershipView(project) }), true;
      if (method !== "PATCH" && method !== "PUT") return false;
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        if (isRecord(body.notify_settings)) {
          state.notify_settings = {
            muted: body.notify_settings.muted === true,
            muted_kinds: Array.isArray(body.notify_settings.muted_kinds)
              ? body.notify_settings.muted_kinds.filter((kind) => typeof kind === "string").slice(0, 32)
              : [],
          };
        }
        if (isRecord(body.own_settings)) state.own_settings = applySettings(state.own_settings, body.own_settings);
        changed();
        json(res, { membership: membershipView(project), effective_notify_settings: notifySettings(state) });
      }), true;
    }
    if (sub === "/members") {
      const rows = [{ ...memberRow(), joined_at: project.created_at }];
      if (method === "GET") return json(res, { members: rows, members_truncated: false, data: rows, items: rows }), true;
      // 本地只有自己一个人：加人 / 删人都明确拒绝，页面会提示「无法添加成员」。
      return method === "POST"
        ? (readBody(req, () => refuse(res, "multi_member_disabled", "本地模式只有你一个人，不能添加成员。")), true)
        : false;
    }
    if (/^\/members\/[^/]+$/.test(sub)) {
      return method === "DELETE"
        ? refuse(res, "multi_member_disabled", "本地模式只有你一个人，不能移除成员。")
        : false;
    }

    // ── 项目页内容：时间线 / 线程 / 消息（本地没有云端会话，一律空列表） ──
    if (sub === "/timeline") {
      if (method !== "GET") return false;
      const page = emptyPage();
      if (url.searchParams.get("include_draft") === "true") page.draft = state.draft ?? null;
      return json(res, page), true;
    }
    if (sub === "/threads") return method === "GET" ? (json(res, emptyPage()), true) : false;
    if (/^\/threads\/[^/]+$/.test(sub)) return method === "GET" ? (json(res, emptyPage()), true) : (resourceGone(res, "thread"), true);
    if (sub === "/threads:import") {
      return method === "POST"
        ? (readBody(req, () => refuse(res, "thread_import_disabled", "本地模式不支持把会话搬进 Code 项目。")), true)
        : false;
    }
    if (sub === "/session_threads") {
      // 原版：把一个云端 Claude Code 会话挂进项目。本地会话没有云端 worker，明确拒绝。
      return method === "POST"
        ? (readBody(req, () => refuse(res, "channel_session_unavailable", "本地模式没有云端会话，不能在项目里开会话；请在 Code 页签直接新建会话。")), true)
        : false;
    }
    if (sub === "/messages") {
      if (method === "GET") return json(res, emptyPage()), true;
      return method === "POST"
        ? (readBody(req, () => refuse(res, "channel_session_unavailable", "本地模式没有云端会话，不能在项目里发消息；请在 Code 页签直接新建会话。")), true)
        : false;
    }
    if (sub === "/messages:search") return method === "POST" ? (readBody(req, () => json(res, { ...emptyPage(), results: [] })), true) : false;
    if (/^\/messages\/[^/]+\/reactions$/.test(sub)) return resourceGone(res, "message");
    if (/^\/messages\/[^/]+$/.test(sub)) return resourceGone(res, "message");

    // ── 草稿（项目输入框里没发出去的文字，重启后还在） ──
    if (sub === "/draft") {
      if (method === "GET") {
        const threadId = url.searchParams.get("thread_id");
        const draft = isRecord(state.draft) && (!threadId || !state.draft.thread_id || state.draft.thread_id === threadId)
          ? state.draft
          : null;
        return json(res, { draft }), true;
      }
      if (method !== "PUT" && method !== "POST") return false;
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const text = typeof body.text === "string" ? body.text.slice(0, 32768) : "";
        if (!text.trim()) {
          delete state.draft;
          changed();
          return json(res, { draft: null });
        }
        state.draft = {
          text,
          ...(typeof body.thread_id === "string" ? { thread_id: body.thread_id.slice(0, 128) } : {}),
          updated_at: now(),
          source: "CHANNEL_DRAFT_SOURCE_SELF",
        };
        changed();
        json(res, { draft: state.draft });
      }), true;
    }

    // ── 配置（默认环境 / 模型） ──
    if (sub === "/config") {
      const view = () => {
        const own = isRecord(state.own_settings) ? state.own_settings : {};
        return {
          channel_id: id,
          default_environment_id: own.default_environment_id ?? null,
          default_model: own.default_model ?? null,
          channel_session_model: own.channel_session_model ?? null,
          effort_level: own.effort_level ?? null,
          memory_enabled: true,
        };
      };
      if (method === "GET") return json(res, view()), true;
      if (method !== "PATCH" && method !== "PUT") return false;
      return readBody(req, (raw) => {
        state.own_settings = applySettings(state.own_settings, decodeJsonBody(req, raw));
        changed();
        json(res, { ...view(), config: view() });
      }), true;
    }

    // ── 插件 / 例程 / 视图 / 首页分区 ──
    if (sub === "/plugins") {
      if (method === "GET") {
        return json(res, { member_plugin_ids: state.member_plugin_ids ?? [], plugins: [], data: [], items: [] }), true;
      }
      if (method !== "POST" && method !== "PUT") return false;
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const ids = Array.isArray(body.member_plugin_ids) ? body.member_plugin_ids
          : Array.isArray(body.plugin_ids) ? body.plugin_ids
          : Array.isArray(body.plugins) ? body.plugins.map((entry) => (typeof entry === "string" ? entry : entry?.id)).filter(Boolean)
          : [];
        state.member_plugin_ids = ids.filter((entry) => typeof entry === "string").slice(0, 200);
        changed();
        json(res, { member_plugin_ids: state.member_plugin_ids });
      }), true;
    }
    if (sub === "/routines") {
      if (method === "GET") return json(res, { routines: [], data: [], items: [], next_cursor: null, has_more: false }), true;
      return method === "POST"
        ? (readBody(req, () => refuse(res, "routines_disabled", "本地模式不支持项目例程（定时任务）。")), true)
        : false;
    }
    if (sub === "/custom_views") {
      if (method === "GET") return json(res, { custom_views: [], data: [], items: [] }), true;
      return method === "POST"
        ? (readBody(req, () => refuse(res, "custom_views_disabled", "本地模式不支持项目自定义视图。")), true)
        : false;
    }
    if (/^\/custom_views\/[^/]+$/.test(sub)) return resourceGone(res, "custom_view");
    if (sub === "/home_sections") {
      // 原版 404 时页面按「没有这个功能」处理，不会报错。
      return method === "GET"
        ? resourceGone(res, "home_sections")
        : method === "PUT" || method === "POST"
          ? (readBody(req, () => refuse(res, "home_sections_disabled", "本地模式不支持项目首页分区。")), true)
          : false;
    }

    // ── 用量 / 余量 / PR / 状态页：本地没有云端数据，明确回「不可用」 ──
    if (sub === "/headroom") return method === "GET" ? (json(res, {}), true) : false;
    if (sub === "/usage" || sub === "/files/usage" || sub === "/pull_requests") {
      // 原版对这三个接口的 404 都有专门分支（unavailable / not_served），比回一个形状不对的 200 安全。
      return method === "GET" ? (resourceGone(res, sub === "/usage" ? "channel_usage" : sub === "/files/usage" ? "project_files_usage" : "pull_requests"), true) : false;
    }
    if (sub === "/protection" || sub === "/status_page/refresh" || sub === "/owner-device-disabled") {
      return method === "POST" ? (readBody(req, () => json(res, {})), true) : false;
    }
    if (sub === "/worker/restart") {
      return method === "POST"
        ? (readBody(req, () => refuse(res, "channel_worker_unavailable", "本地模式没有项目 worker 可以重启。")), true)
        : false;
    }
    if (sub === "/remote-control-preapproval") {
      if (method === "GET") return json(res, { folders: [], paths: [] }), true;
      return method === "POST" ? (readBody(req, () => json(res, { folders: [], paths: [] })), true) : false;
    }
    if (sub.startsWith("/remote-control-preapproval/")) {
      return method === "POST" ? (readBody(req, () => json(res, { folders: [], paths: [] })), true) : false;
    }
    if (sub === "/remote-control-worktree") return method === "POST" ? (readBody(req, () => json(res, {})), true) : false;

    // ── 附件 / 产物 / 卡片动作：本地没有消息，一律 404 ──
    if (sub === "/attachments") return method === "GET" ? (json(res, emptyPage()), true) : false;
    if (/^\/attachments\/[^/]+\/content$/.test(sub) || /^\/attached_outputs\/[^/]+$/.test(sub)) return resourceGone(res, "attachment");
    if (/^\/(decisions|delegations|skill-proposals|setup-proposals|project-proposals|issue-reports)\/[^/]+/.test(sub)) {
      return (resourceGone(res, "message"), true);
    }

    // ── 项目文件 ──
    if (sub.startsWith("/files:")) {
      const operation = sub.slice("/files:".length);
      if (!codeFiles) return filesUnavailable(res);
      if (method !== "POST") return false;
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        if (operation === "list") {
          const result = codeFiles.list(project, body.path, { recursive: body.recursive === true, limit: body.limit });
          if (result.error) return refuse(res, result.error, `files:list refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "write") {
          const result = codeFiles.write(project, body.files);
          if (result.error) return refuse(res, result.error, `files:write refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "open") {
          const result = codeFiles.open(project, body.path, { offset: body.range_offset, length: body.range_length });
          if (result.error === "not_found") return resourceGone(res, "file");
          if (result.error) return refuse(res, result.error, `files:open refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "mkdir") {
          const result = codeFiles.mkdir(project, body.path);
          if (result.error) return refuse(res, result.error, `files:mkdir refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "move") {
          const result = codeFiles.move(project, body.source_path, body.destination_path);
          if (result.error === "not_found") return resourceGone(res, "file");
          if (result.error) return refuse(res, result.error, `files:move refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "delete") {
          const result = codeFiles.remove(project, body.path, body.recursive === true);
          if (result.error === "not_found") return resourceGone(res, "file");
          if (result.error) return refuse(res, result.error, `files:delete refused (${result.error})`);
          return json(res, result);
        }
        if (operation === "beginUpload") {
          // 直传（预签名上传）本地没有对象存储；页面会退回到 files:write。
          return (refuse(res, "project_files_direct_upload_disabled", "本地模式不支持直传，请走 files:write。"), true);
        }
        return (refuse(res, "unsupported_endpoint", `Unsupported files operation: ${operation}`, 404), true);
      }), true;
    }

    return refuse(res, "unsupported_endpoint", `Unsupported channels endpoint: ${sub}`, 404), true;
  }

  /**
   * 一个项目要带给模型的上下文：{ system, blocks }。项目不存在、什么都没有时返回 null。
   * 文本知识按添加顺序（最早的在前）拼成 documents，指令放在最后。
   */
  function context(projectUuid) {
    const project = projectUuid ? getProject(projectUuid) : null;
    if (!project) return null;
    const parts = [];
    const docs = [...project.docs].reverse()
      .map((doc) => ({ doc, content: blobs.get(doc.uuid)?.toString("utf8") }))
      .filter((entry) => entry.content);
    if (docs.length) {
      parts.push(
        "The user has added the following documents to the project knowledge. Use them when they are relevant.",
        `<documents>\n${docs.map(({ doc, content }, index) =>
          `<document index="${index + 1}">\n<source>${escapeXml(doc.file_name)}</source>\n<document_content>\n${content}\n</document_content>\n</document>`).join("\n")}\n</documents>`,
      );
    }
    if (project.prompt_template.trim()) {
      parts.push(`The user has set the following instructions for this project. Follow them.\n<project_instructions>\n${project.prompt_template.trim()}\n</project_instructions>`);
    }
    const blocks = [];
    for (const file of [...project.files].reverse()) {
      const data = blobs.get(file.file_uuid);
      if (!data) continue;
      const source = { type: "base64", media_type: file.mime, data: data.toString("base64") };
      blocks.push(file.file_kind === "image"
        ? { type: "image", source }
        : { type: "document", source, title: file.file_name });
    }
    if (!parts.length && !blocks.length) return null;
    return { system: parts.length ? `Project: ${project.name}\n\n${parts.join("\n\n")}` : "", blocks };
  }

  return {
    handle,
    handleChannels,
    context,
    /** 项目 uuid 或 Code 面板的 chan_ id → 内部 uuid（认不出返回 null）。 */
    resolveId,
    /** 项目 uuid → Code 面板对外的 chan_ id。 */
    channelIdOf,
    get: getProject,
    has: (uuid) => Boolean(getProject(uuid)),
    remove: deleteProject,
  };
}
