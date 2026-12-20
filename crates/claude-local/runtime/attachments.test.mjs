import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { createAttachmentApi } from "./attachments.mjs";
import { withProjectContext } from "./projects.mjs";
import { modelSelectors } from "./runtime.mjs";
import { toResponsesRequest } from "./responses.mjs";

const org = crypto.randomUUID();
const root = `/api/organizations/${org}`;
const upload = `/api/${org}/upload`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ODQAAAAASUVORK5CYII=", "base64");
const pdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF");
const url = (path) => new URL(path, "https://claude.ai");
const conversation = () => ({ uuid: crypto.randomUUID(), chat_messages: [] });
const chat = (conv) => `${root}/chat_conversations/${conv.uuid}`;
const json = (res, data, status = 200) => Object.assign(res, { status, data });
const instance = (now) => createAttachmentApi({ org, sessionKey: "fake", json, now });
const login = (api) => `sessionKey=fake; ${api.cookies()[0].split(";")[0]}`;
const client = (cookie, url) => ({ headers: { cookie }, url });

// 仅用内存流，既不打开端口，也不加载 Desktop、证书或状态文件。
async function request(api, cookie, path, body, headers = {}) {
  const req = Object.assign(Readable.from(body ? [body] : []), { method: body ? "POST" : "GET", headers: { cookie, ...headers } });
  const res = {
    writeHead(status, headers) { Object.assign(this, { status, headers }); },
    end(data) { this.data = data; },
  };
  res.handled = await api.handle(req, res, url(path), url(path).pathname);
  return res;
}
async function post(api, cookie, path = upload, data = png, type = "image/png", name = "图片.png") {
  const form = new FormData();
  form.append("file", new Blob([data], { type }), name);
  form.append("client_upload_id", crypto.randomUUID());
  const part = new Response(form);
  return request(api, cookie, path, Buffer.from(await part.arrayBuffer()), { "content-type": part.headers.get("content-type") });
}
function send(api, cookie, conv, body, prompt = "read", suffix = "completion") {
  return api.prepare(client(cookie), url(`${chat(conv)}/${suffix}`), conv, body, "human", prompt);
}

test("synthetic selector exposes local image and PDF inputs only in Chat and Cowork", () => {
  const config = { model: "local", models: ["local", "pool/test"] };
  for (const { id, models } of modelSelectors(config).model_selector_config) {
    const enabled = id === "chat" || id === "cowork";
    for (const { capabilities } of models) {
      assert.equal(capabilities.mm_images, enabled, id);
      assert.equal(capabilities.mm_pdf, enabled, id);
    }
  }
});

test("Chat multipart → previews → multimodal completion2 and history, without serializing attachment data", async () => {
  const api = instance(), cookie = login(api), conv = conversation();
  assert.deepEqual(api.cookies(client(cookie)), []);
  const image = await post(api, cookie);
  assert.equal(image.status, 200);
  assert.equal(image.data.file_name, "图片.png");
  assert.equal(image.data.preview_asset.image_width, 1);
  for (const asset of [image.data.thumbnail_asset, image.data.preview_asset]) {
    const result = await request(api, cookie, asset.url);
    assert.equal(result.status, 200);
    assert.match(result.headers["cache-control"], /no-store/);
    assert.deepEqual(result.data, png);
  }
  const doc = await post(api, cookie, `${root}/conversations/${conv.uuid}/wiggle/upload-file`, pdf, "application/pdf", "file.pdf");
  assert.equal(doc.data.document_asset.page_count, 1);
  assert.deepEqual((await request(api, cookie, doc.data.document_asset.url)).data, pdf);
  const body = { files: [image.data.file_uuid, doc.data.file_uuid], attachments: [{ file_name: "a.txt", extracted_content: "inline sample" }] };
  const prepared = send(api, cookie, conv, body, "question", "completion2");
  const blocks = prepared.messages[0].content;
  assert.deepEqual(blocks.map((b) => b.type), ["image", "document", "text", "text"]);
  assert.equal(blocks[0].source.data, png.toString("base64"));
  assert.equal(blocks[1].source.media_type, "application/pdf");
  assert.equal(blocks[2].text, "a.txt\ninline sample");
  assert.equal(blocks[3].text, "question");
  const payload = withProjectContext({ model: "test", messages: prepared.messages }, { blocks: [{ type: "text", text: "context" }] });
  const input = toResponsesRequest(payload).input[0].content;
  assert.deepEqual(input.map((b) => b.type), ["input_text", "input_image", "input_file", "input_text", "input_text"]);
  const message = { uuid: "first", sender: "human", text: "question" };
  conv.chat_messages.push(message, { sender: "assistant", text: "answer" });
  prepared.remember(message);
  assert.doesNotMatch(JSON.stringify(conv), /inline sample|file_uuid|sessionKey|base64/);
  assert.deepEqual(send(api, cookie, conv, {}).messages[0].content, blocks);
  const view = api.describe(client(cookie, chat(conv)), conv, message);
  assert.equal(view.attachments[0].extracted_content, "inline sample");
  assert.equal(view.files_v2[0].file_uuid, image.data.file_uuid);
  assert.deepEqual(api.describe(client(login(api), chat(conv)), conv, message), {});
  assert.deepEqual(api.describe(client(cookie, chat(conv).replace(org, "other")), conv, message), {});
  assert.throws(() => send(api, login(api), conv, {}), { status: 404 });
});

test("Chat WebP upload and preview remain original while Responses sends JPEG", async () => {
  const api = instance(), cookie = login(api), conv = conversation();
  const bytes = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvAQAAEAcQ/Y8CBiKi/wEA", "base64");
  const image = await post(api, cookie, upload, bytes, "image/webp", "截图.webp");
  assert.equal(image.status, 200);
  const prepared = send(api, cookie, conv, { files: [image.data.file_uuid] });
  const mapped = toResponsesRequest({ model: "test", messages: prepared.messages });
  assert.match(mapped.input[0].content[0].image_url, /^data:image\/jpeg;base64,\/9j\//);
  assert.equal(prepared.messages[0].content[0].source.media_type, "image/webp");
  assert.deepEqual((await request(api, cookie, image.data.preview_asset.url)).data, bytes);
});

test("Cowork form and organization contents are local to the uploading browser and instance", async () => {
  const api = instance(), cookie = login(api), other = login(api), second = instance();
  const uploaded = await post(api, cookie, `${root}/cowork/attachments`);
  assert.equal(uploaded.data.file_kind, "image");
  const id = uploaded.data.file_uuid;
  const path = `${root}/files/${id}/contents`;
  assert.deepEqual((await request(api, cookie, path)).data, png);
  assert.equal((await request(api, other, path)).status, 404);
  assert.equal((await request(second, cookie, path)).status, 403);
  assert.equal((await request(api, cookie, path.replace(org, "other"))).status, 403);
  assert.equal((await request(api, cookie.replace("fake", "wrong"), path)).status, 403);
  assert.equal((await request(api, cookie, path, null, { authorization: "Bearer unknown" })).status, 403);
  assert.equal((await post(api, "", upload)).status, 403);
  assert.throws(() => send(api, cookie, conversation(), { files: [id] }), { status: 404 });
});

test("unbound IDs bind only after full validation, and cannot cross conversations or outlive removal or expiry", async () => {
  let clock = 0;
  const api = instance(() => clock), cookie = login(api), a = conversation(), b = conversation();
  const id = (await post(api, cookie)).data.file_uuid;
  assert.throws(() => send(api, cookie, a, { files: [id, crypto.randomUUID()] }), { status: 404 });
  const sent = send(api, cookie, b, { files_v2: [{ file_uuid: id }] }, "");
  assert.equal(sent.messages[0].content.length, 1);
  assert.throws(() => send(api, cookie, a, { files: [id] }), { status: 404 });
  api.forget(b.uuid);
  assert.throws(() => send(api, cookie, b, { files: [id] }), { status: 404 });
  const text = await post(api, cookie, `${upload}?chat_conversation_uuid=${a.uuid}`, "content", "text/plain", "sample.txt");
  const body = { files: [text.data.file_uuid] };
  assert.throws(() => send(api, cookie, b, body), { status: 404 });
  assert.match(send(api, cookie, a, body).messages[0].content[0].text, /content/);
  clock += 7200001;
  assert.throws(() => send(api, cookie, a, body), { status: 404 });
});

test("invalid types, oversize, malformed multipart, paths and unsupported backends fail explicitly", async () => {
  const api = instance(), cookie = login(api), conv = conversation();
  for (const [data, type, name, status] of [
    ["fake", "image/png", "a.png", 415], [png, "image/jpeg", "a.jpg", 415],
    ["<svg/>", "image/svg+xml", "a.svg", 415], ["%PDF-1.4", "application/pdf", "a.pdf", 415],
    [Buffer.alloc(0), "image/png", "a.png", 400], [png, "image/png", "../file.png", 400],
    [Buffer.alloc(1048577), "text/plain", "file.txt", 413],
  ]) assert.equal((await post(api, cookie, upload, data, type, name)).status, status, name);
  const headers = { "content-type": "multipart/form-data; boundary=broken" };
  assert.equal((await request(api, cookie, upload, Buffer.from("bad"), headers)).status, 400);
  assert.equal((await request(api, cookie, upload, Buffer.alloc(11 * 1024 * 1024), headers)).status, 413);
  assert.equal((await request(api, cookie, `${root}/conversations/${conv.uuid}/wiggle/download-file?path=invalid`)).status, 501);
  assert.equal((await request(api, cookie, `${root}/files/prepare-upload`)).status, 501);
  assert.equal((await request(api, cookie, `/api/${org}/files/${crypto.randomUUID()}/preview`)).handled, false);
  for (const body of [{ files: ["../x"] }, { files: ["https://example.invalid"] }, { files: {} }, { attachments: [{ path: "x" }] }, { attachments: [{ file_name: "../x", extracted_content: "test" }] }]) {
    assert.throws(() => send(api, cookie, conv, body), { status: 400 });
  }
  assert.throws(() => send(api, cookie, conv, { files: Array(21).fill("x") }), { status: 413 });
});

test("bounded compressed completions and ordinary text without attachment cookies", async () => {
  const api = instance();
  const read = (s) => api.readCompletion(Object.assign(Readable.from([gzipSync(s)]), { headers: { "content-encoding": "gzip" } }));
  assert.deepEqual(await read('{"prompt":"test"}'), { prompt: "test" });
  await assert.rejects(read("broken"), { status: 400 });
  await assert.rejects(read(" ".repeat(5 * 1024 * 1024)), { status: 413 });
  assert.deepEqual(send(api, "", conversation(), {}).messages, [{ role: "user", content: "read" }]);
});
