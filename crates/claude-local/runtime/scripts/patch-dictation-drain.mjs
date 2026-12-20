#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetUrl = "https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c342ae4ef-ROR3Yba4.js";
const assetKey = assetUrl.replace(/^https:\/\//, "");
const cacheName = crypto.createHash("sha1").update(assetKey).digest("hex");
const oldTimeout = "D=2e3";
const previousMockTimeout = "D=3e4";
const mockTimeout = "D=125e3";
const backupDirName = ".dictation-drain-backup";
const electronCacheDefault = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Claude",
  "Cache",
  "Cache_Data",
);

function occurrences(text, value) {
  return text.split(value).length - 1;
}

export function patchDictationBundle(input) {
  const source = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
  validateTargetBundle(source);

  const oldCount = occurrences(source, oldTimeout);
  const previousCount = occurrences(source, previousMockTimeout);
  const patchedCount = occurrences(source, mockTimeout);
  if (oldCount === 1 && previousCount === 0 && patchedCount === 0) {
    return Buffer.from(source.replace(oldTimeout, mockTimeout), "utf8");
  }
  if (oldCount === 0 && previousCount === 1 && patchedCount === 0) {
    return Buffer.from(source.replace(previousMockTimeout, mockTimeout), "utf8");
  }
  if (oldCount === 0 && previousCount === 0 && patchedCount === 1) return Buffer.from(source, "utf8");
  throw new Error("Cached dictation asset has an unexpected drain timeout");
}

function validateTargetBundle(source) {
  const isTarget = source.startsWith('import{ph as e}from"./preload-helper-')
    && source.includes('JSON.stringify({type:"CloseStream"})')
    && source.includes("c?A:D+l")
    && source.includes("A=6e4")
    && source.includes('i==="TranscriptEndpoint"');
  if (!isTarget) throw new Error("Cached dictation asset does not match the expected client contract");
}

function patchState(input) {
  const source = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
  try {
    validateTargetBundle(source);
  } catch {
    return null;
  }
  const oldCount = occurrences(source, oldTimeout);
  const previousCount = occurrences(source, previousMockTimeout);
  const patchedCount = occurrences(source, mockTimeout);
  if (oldCount === 1 && previousCount === 0 && patchedCount === 0) {
    const original = Buffer.from(source, "utf8");
    return {
      kind: "original",
      body: original,
      original,
      patched: Buffer.from(source.replace(oldTimeout, mockTimeout), "utf8"),
    };
  }
  if (oldCount === 0 && previousCount === 1 && patchedCount === 0) {
    const original = Buffer.from(source.replace(previousMockTimeout, oldTimeout), "utf8");
    try {
      validateTargetBundle(original.toString("utf8"));
    } catch {
      return null;
    }
    return {
      kind: "previous",
      body: Buffer.from(source, "utf8"),
      original,
      patched: Buffer.from(source.replace(previousMockTimeout, mockTimeout), "utf8"),
    };
  }
  if (oldCount === 0 && previousCount === 0 && patchedCount === 1) {
    const original = Buffer.from(source.replace(mockTimeout, oldTimeout), "utf8");
    try {
      validateTargetBundle(original.toString("utf8"));
    } catch {
      return null;
    }
    return { kind: "patched", body: Buffer.from(source, "utf8"), original, patched: Buffer.from(source, "utf8") };
  }
  return null;
}

export function extractElectronCacheAsset(entry, expectedUrl = assetUrl) {
  const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
  const url = Buffer.from(expectedUrl, "utf8");
  const urlOffset = bytes.indexOf(url);
  if (urlOffset < 0 || bytes.indexOf(url, urlOffset + url.length) >= 0) {
    throw new Error("Expected exactly one matching Electron cache URL");
  }

  const bodyStart = urlOffset + url.length;
  const responseHeaderStart = bytes.indexOf(Buffer.from("HTTP/1.1 200 OK\0", "ascii"), bodyStart);
  const contentLengthStart = responseHeaderStart < 0
    ? -1
    : bytes.indexOf(Buffer.from("content-length: ", "ascii"), responseHeaderStart);
  if (responseHeaderStart < 0 || contentLengthStart < 0) {
    throw new Error("Electron cache entry is missing an HTTP 200 response header");
  }

  const contentLengthEnd = bytes.indexOf(0, contentLengthStart);
  const lengthText = bytes.subarray(contentLengthStart + 16, contentLengthEnd).toString("ascii");
  if (contentLengthEnd < 0 || !/^\d+$/.test(lengthText)) {
    throw new Error("Electron cache entry has an invalid content length");
  }

  const contentLength = Number(lengthText);
  const bodyEnd = bodyStart + contentLength;
  if (!Number.isSafeInteger(contentLength) || bodyEnd > responseHeaderStart) {
    throw new Error("Electron cache body bounds are invalid");
  }
  const body = bytes.subarray(bodyStart, bodyEnd);
  patchDictationBundle(body);
  return Buffer.from(body);
}

function cachePaths(cacheDir) {
  const bodyPath = path.join(cacheDir, cacheName);
  return {
    bodyPath,
    metaPath: `${bodyPath}.json`,
    backupDir: path.join(cacheDir, backupDirName),
    backupBodyPath: path.join(cacheDir, backupDirName, cacheName),
    backupMetaPath: path.join(cacheDir, backupDirName, `${cacheName}.json`),
  };
}

function readMeta(metaPath) {
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function validateMeta(meta) {
  return meta?.status === 200
    && meta.url === assetKey
    && typeof meta.headers?.["content-type"] === "string"
    && !meta.headers?.["content-encoding"];
}

function cacheMetadata(body) {
  return {
    status: 200,
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
    },
    url: assetKey,
  };
}

function writeFileAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", mode);
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function writeMetadata(filePath, metadata) {
  writeFileAtomic(filePath, `${JSON.stringify(metadata)}\n`);
}

function cleanupTemporaryFiles(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.includes(".tmp-")) {
      try { fs.unlinkSync(path.join(directory, entry.name)); } catch {}
    }
  }
}

function locateElectronAsset(cacheDir, expectedUrl = assetUrl) {
  if (!fs.existsSync(cacheDir)) return null;
  const matches = [];
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith("_0")) continue;
    const filePath = path.join(cacheDir, entry.name);
    try {
      const bytes = fs.readFileSync(filePath);
      if (!bytes.includes(Buffer.from(expectedUrl, "utf8"))) continue;
      matches.push(extractElectronCacheAsset(bytes, expectedUrl));
    } catch {
      // A partially written or incompatible Electron cache entry should not block
      // the download fallback; another valid entry or the network can supply it.
    }
  }
  if (matches.length === 0) return null;
  const first = matches[0];
  if (matches.some((body) => !body.equals(first))) {
    throw new Error("Multiple different versions of the dictation asset are cached");
  }
  return first;
}

async function downloadAsset(fetchAsset) {
  const response = await fetchAsset(assetUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status !== 200) {
    throw new Error(`Dictation drain asset download failed: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 8 * 1024 * 1024) {
    throw new Error("Dictation drain asset download exceeds the size limit");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new Error("Dictation drain asset download exceeds the size limit");
    }
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks, size);
  if (!body.length || body.length > 8 * 1024 * 1024) {
    throw new Error("Dictation drain asset download returned an invalid size");
  }
  const contentType = response.headers.get("content-type");
  if (!/^text\/javascript(?:;|$)|^application\/(?:javascript|ecmascript)(?:;|$)/i.test(contentType ?? "")) {
    throw new Error("Dictation drain asset download has an invalid content type");
  }
  patchDictationBundle(body);
  return {
    body,
    meta: {
      status: 200,
      headers: {
        "content-type": contentType,
        "content-length": String(body.length),
        "cache-control": "no-store",
      },
      url: assetKey,
    },
  };
}

function readLocalAsset(paths) {
  if (!fs.existsSync(paths.bodyPath)) return null;
  let body;
  try {
    body = fs.readFileSync(paths.bodyPath);
  } catch {
    return null;
  }
  const state = patchState(body);
  if (!state) return null;
  const meta = readMeta(paths.metaPath);
  if (!validateMeta(meta)) {
    return { ...state, meta: cacheMetadata(state.original), metaValid: false };
  }
  return { ...state, meta, metaValid: true };
}

function readBackupAsset(paths) {
  if (!fs.existsSync(paths.backupBodyPath)) return null;
  let body;
  try {
    body = fs.readFileSync(paths.backupBodyPath);
  } catch {
    return null;
  }
  const state = patchState(body);
  if (!state || state.kind !== "original") return null;
  const meta = readMeta(paths.backupMetaPath);
  if (!validateMeta(meta)) return { body, meta: cacheMetadata(body), metaValid: false };
  return { body, meta, metaValid: true };
}

async function loadOriginalAsset({ electronCacheDir, fetchAsset }) {
  const cached = locateElectronAsset(electronCacheDir);
  if (cached) return { body: cached, meta: cacheMetadata(cached) };
  const downloaded = await downloadAsset(fetchAsset);
  return { body: downloaded.body, meta: downloaded.meta };
}

export async function applyPatch({
  cacheDir = path.join(here, ".cache"),
  electronCacheDir = electronCacheDefault,
  fetchAsset = fetch,
} = {}) {
  const paths = cachePaths(cacheDir);
  const local = readLocalAsset(paths);
  const backup = readBackupAsset(paths);

  let status = "patched";
  let originalBody;
  let originalMeta;
  if (local && backup) {
    originalBody = backup.body;
    originalMeta = backup.meta;
    status = local.kind === "previous" ? "updated"
      : local.kind === "patched" && local.body.equals(patchDictationBundle(originalBody)) ? "already-patched"
      : "patched";
  } else if (local) {
    originalBody = local.original;
    originalMeta = local.meta;
    status = local.kind === "previous" ? "updated"
      : local.kind === "patched" ? "already-patched"
      : "patched";
  } else if (backup) {
    originalBody = backup.body;
    originalMeta = backup.meta;
  } else if (!fs.existsSync(paths.bodyPath) && !fs.existsSync(paths.metaPath)
    && !fs.existsSync(paths.backupBodyPath) && !fs.existsSync(paths.backupMetaPath)) {
    const source = await loadOriginalAsset({ electronCacheDir, fetchAsset });
    originalBody = source.body;
    originalMeta = source.meta;
  } else {
    // Existing cache files are incomplete or corrupt; discard them and fetch a clean copy.
    const source = await loadOriginalAsset({ electronCacheDir, fetchAsset });
    originalBody = source.body;
    originalMeta = source.meta;
  }

  if (!validateMeta(originalMeta)) originalMeta = cacheMetadata(originalBody);
  const patchedBody = patchDictationBundle(originalBody);
  const backupIsCurrent = backup && backup.body.equals(originalBody) && backup.metaValid;
  const cacheIsCurrent = local && local.body.equals(patchedBody) && local.metaValid;

  cleanupTemporaryFiles(cacheDir);
  cleanupTemporaryFiles(paths.backupDir);
  if (!backupIsCurrent) {
    writeFileAtomic(paths.backupBodyPath, originalBody);
    writeMetadata(paths.backupMetaPath, originalMeta);
  }
  if (!cacheIsCurrent) {
    writeFileAtomic(paths.bodyPath, patchedBody);
    writeMetadata(paths.metaPath, originalMeta);
  }
  return status;
}

export function restorePatch({ cacheDir = path.join(here, ".cache") } = {}) {
  const paths = cachePaths(cacheDir);
  const backup = readBackupAsset(paths);
  if (!backup) throw new Error("No reversible dictation asset backup exists");
  const state = patchState(backup.body);
  if (!state || state.kind !== "original") {
    throw new Error("Saved asset backup is not the expected unpatched version");
  }
  writeFileAtomic(paths.bodyPath, backup.body);
  writeMetadata(paths.metaPath, backup.meta);
  return "restored";
}

function parseArgs(argv) {
  const options = { action: null, cacheDir: path.join(here, ".cache"), electronCacheDir: electronCacheDefault };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") options.action = "apply";
    else if (arg === "--restore") options.action = "restore";
    else if (arg === "--cache-dir") options.cacheDir = path.resolve(argv[++i] ?? "");
    else if (arg === "--electron-cache-dir") options.electronCacheDir = path.resolve(argv[++i] ?? "");
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.action) throw new Error("Choose --apply or --restore");
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.action === "apply" && process.env.CLAUDE_LOCAL_MODE !== "mock") {
      throw new Error("Applying the dictation asset patch requires CLAUDE_LOCAL_MODE=mock");
    }
    const result = options.action === "apply"
      ? await applyPatch(options)
      : restorePatch(options);
    console.log(`Claude local dictation asset: ${result}`);
  } catch (error) {
    console.error(`Claude local dictation asset patch refused: ${error.message}`);
    process.exitCode = 1;
  }
}
