// 完整模式的页面状态持久化与校验。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validConnector } from "./connectors.mjs";
import { installablePlugin } from "./plugins.mjs";
import { validProject } from "./projects.mjs";
import { isText, isRecord } from "./runtime.mjs";

const MAX_STATE_BYTES = 32 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isId = (value) => typeof value === "string" && idPattern.test(value);
const isDate = (value) => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));

function validateTurn(turn) {
  return isRecord(turn) &&
    ["humanId", "asstId", "groupId", "blockId"].every((key) => isId(turn[key])) &&
    (turn.humanParent === undefined || isId(turn.humanParent)) &&
    Number.isSafeInteger(turn.humanIndex) && turn.humanIndex >= 0 &&
    Number.isSafeInteger(turn.asstIndex) && turn.asstIndex >= 0 &&
    isText(turn.prompt) && isText(turn.text) &&
    typeof turn.complete === "boolean" &&
    (turn.model === undefined || isText(turn.model, 512)) &&
    (turn.stopReason === null || isText(turn.stopReason, 128)) &&
    isDate(turn.created);
}

function validateConversation(conv) {
  return isRecord(conv) && isId(conv.uuid) && isText(conv.name, 4096) &&
    (conv.model === undefined || isText(conv.model, 512)) &&
    isDate(conv.created_at) && isDate(conv.updated_at) &&
    Number.isSafeInteger(conv.nextIndex) && conv.nextIndex >= 0 &&
    (conv.leafMessageId === null || isId(conv.leafMessageId)) &&
    (conv.project_uuid === undefined || conv.project_uuid === null || isId(conv.project_uuid)) &&
    Array.isArray(conv.turns) && conv.turns.length <= 10000 && conv.turns.every(validateTurn) &&
    Array.isArray(conv.chat_messages) && conv.chat_messages.length <= 20000 &&
    conv.chat_messages.every((message) => isRecord(message) && isId(message.uuid) &&
      ["human", "assistant"].includes(message.sender) && isText(message.text) &&
      Number.isSafeInteger(message.index) && message.index >= 0 && isDate(message.created_at) &&
      (message.parent_message_uuid === null || isId(message.parent_message_uuid)));
}

function validateNotifications(entry) {
  if (!isRecord(entry) || !isId(entry.org) || !isRecord(entry.value)) return false;
  const state = entry.value;
  if (!isRecord(state.preferences) || !isRecord(state.preferences.feature_preference) ||
    !isRecord(state.effective_preferences) || !isRecord(state.push_reachability)) return false;
  const reachability = state.push_reachability;
  if (typeof reachability.has_active_channel !== "boolean" ||
    !Array.isArray(reachability.platforms) || reachability.platforms.length > 64 ||
    !reachability.platforms.every((platform) => isText(platform, 128)) ||
    !(reachability.most_recent_token_refresh === null || isDate(reachability.most_recent_token_refresh))) return false;
  return [state.preferences.feature_preference, state.effective_preferences].every((features) =>
    Object.entries(features).length <= 512 && Object.entries(features).every(([feature, channels]) =>
      isText(feature, 256) && isRecord(channels) && Object.entries(channels).every(([key, value]) =>
        ["enable_push", "enable_email"].includes(key) ? typeof value === "boolean" :
          ["push_source", "email_source"].includes(key) && isText(value, 64))));
}

const VALID_EGRESS_TEMPLATES = new Set(["package_managers", "custom", "full_egress"]);

function validateAccountSettings(settings) {
  if (!isRecord(settings)) return false;
  const entries = Object.entries(settings);
  if (entries.length > 64) return false;
  for (const [key, value] of entries) {
    if (!isText(key, 128) || key === "__proto__" || key === "constructor" || key === "prototype") return false;
    if (key === "enabled_wiggle_egress") {
      if (!(typeof value === "boolean" || value === null)) return false;
      continue;
    }
    if (key === "wiggle_egress_hosts_template") {
      if (!(value === null || (typeof value === "string" && VALID_EGRESS_TEMPLATES.has(value)))) return false;
      continue;
    }
    if (key === "wiggle_egress_allowed_hosts") {
      if (!(value === null || (Array.isArray(value) && value.length <= 500 && value.every((host) => isText(host, 255))))) {
        return false;
      }
      continue;
    }
    if (!(value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || isText(value, 512))) {
      return false;
    }
  }
  return true;
}

/**
 * `plugins`：装上的插件，id → 安装时那份目录记录。`connectors`：添加的连接器，uuid → 记录（含登录令牌）。
 * `projects`：项目，uuid → 记录（知识正文和文件不在这里，见 projects.mjs）。
 * `accountSettings`：账号偏好设置（含 Cowork 出站网络白名单）。旧状态文件没有这几项。
 */
export function createStateStore(
  file,
  conversations,
  notifications,
  warn = () => {},
  plugins = new Map(),
  connectors = new Map(),
  projects = new Map(),
  accountSettings = null,
) {
  let timer;
  let disabled = false;
  if (file && fs.existsSync(file)) {
    try {
      if (fs.statSync(file).size > MAX_STATE_BYTES) throw new Error("State exceeds size limit");
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.conversations) ||
        state.conversations.length > 2000 || !state.conversations.every(validateConversation) ||
        !Array.isArray(state.notifications) || state.notifications.length > 2000 ||
        !state.notifications.every(validateNotifications) ||
        !(state.plugins === undefined || Array.isArray(state.plugins) && state.plugins.length <= 500 &&
          state.plugins.every(installablePlugin)) ||
        !(state.connectors === undefined || Array.isArray(state.connectors) && state.connectors.length <= 500 &&
          state.connectors.every(validConnector)) ||
        !(state.projects === undefined || Array.isArray(state.projects) && state.projects.length <= 2000 &&
          state.projects.every(validProject)) ||
        !(state.accountSettings === undefined || validateAccountSettings(state.accountSettings))) throw new Error("Invalid state contract");
      for (const conv of state.conversations) {
        // 中断的请求不自动重发，避免重启后重复计费或执行。
        for (const turn of conv.turns) {
          if (!turn.complete) {
            turn.complete = true;
            turn.stopReason = "interrupted";
          }
          turn.replyStarted = false;
          turn.created = new Date(turn.created);
        }
        conversations.set(conv.uuid, conv);
      }
      for (const entry of state.notifications) notifications.set(entry.org, entry.value);
      for (const entry of state.plugins ?? []) plugins.set(entry.id, entry);
      for (const entry of state.connectors ?? []) connectors.set(entry.uuid, entry);
      for (const entry of state.projects ?? []) projects.set(entry.uuid, entry);
      if (accountSettings && isRecord(state.accountSettings)) {
        Object.assign(accountSettings, state.accountSettings);
      }
    } catch {
      disabled = true;
      warn("Local conversation state is invalid; the original file was preserved");
    }
  }
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!file || disabled) return;
    let temporary;
    try {
      const body = Buffer.from(JSON.stringify({
        version: 1,
        conversations: [...conversations.values()],
        notifications: [...notifications].map(([org, value]) => ({ org, value })),
        plugins: [...plugins.values()],
        connectors: [...connectors.values()],
        projects: [...projects.values()],
        ...(accountSettings ? { accountSettings } : {}),
      }));
      if (body.length > MAX_STATE_BYTES) throw new Error("State exceeds size limit");
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, body, { mode: 0o600 });
      fs.renameSync(temporary, file);
      fs.chmodSync(file, 0o600);
    } catch {
      warn("Local conversation state could not be saved");
    }
  };
  return {
    flush,
    changed() {
      if (!file || disabled || timer) return;
      timer = setTimeout(flush, 250);
      timer.unref();
    },
  };
}
