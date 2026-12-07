import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  claudeState, compareVersions, configInputText, configValues, countUnlockedCapabilities,
  desktopLaunchReady, emptyProfile, extensionRuntimeNote, extensionsPage, formatWindow, hostOf,
  launchBlockReason, LINUX_MODE_LABEL, LINUX_ONE_P_MODE_LABEL, listenAutoTakeover, localCaControls,
  localizedText, normalizeModels, parseConfigInput, platformForStatus, profileProblem, SECRET_MASK,
  settingsVisibility, setupSteps, showStatusWarning, showVoiceSettings, sideModeLabel, supportsOneP,
  templateLabel, type ClaudeCapabilities, type ClaudeStatus, type ExtensionConfigField,
  type ExtensionInfo,
} from "./model.ts";

const status = (patch: Partial<ClaudeStatus> = {}): ClaudeStatus => ({
  supported: true, sourceApp: "", version: "1.0", claudeRunning: false, running: false, connected: false,
  caReady: true, caTrusted: true, caMachineSupported: true, caMachineTrusted: false, nodeAvailable: true, dictationReady: true, models: [], needsRestart: false,
  config: { enabled: true, model: "", localization: true, voiceInput: false, computerUse: false, backgroundMode: false },
  ...patch,
});

test("上游表单：要有效的 Base URL 和默认模型，不能写到 /v1/messages", () => {
  const profile = { ...emptyProfile(), baseUrl: "https://api.example.com", model: "glm-5" };
  assert.equal(profileProblem(profile), null);
  assert.equal(profileProblem({ ...profile, baseUrl: "" }), "填一个 Base URL");
  assert.equal(profileProblem({ ...profile, baseUrl: "api.example.com" }), "Base URL 不是有效地址");
  assert.equal(profileProblem({ ...profile, baseUrl: "ftp://x" }), "Base URL 要以 http:// 或 https:// 开头");
  assert.match(profileProblem({ ...profile, baseUrl: "https://x/v1/messages" }) ?? "", /不要带/);
  assert.equal(profileProblem({ ...profile, model: " " }), "选一个默认模型");
  assert.equal(hostOf("http://127.0.0.1:3425"), "127.0.0.1:3425");
});

test("模型列表去重，默认模型排第一", () => {
  assert.deepEqual(normalizeModels(["b", " a ", "b", ""], "a"), ["a", "b"]);
});

test("Responses 接口保留 /v1，Anthropic 仍使用根地址", () => {
  const profile = { ...emptyProfile(), baseUrl: "https://responses.example/v1", model: "gpt-6-astra", apiFormat: "openai_responses" as const };
  assert.equal(profileProblem(profile), null);
  assert.match(profileProblem({ ...profile, baseUrl: "https://responses.example/v1/responses" }) ?? "", /不要带 \/responses/);
  assert.match(profileProblem({ ...profile, apiFormat: "anthropic" }) ?? "", /不要带 \/v1/);
  assert.equal(emptyProfile().apiFormat, "anthropic");
});

test("状态文案：已连接、运行中、外部打开、未启动", () => {
  assert.deepEqual(claudeState(null, null), { text: "正在检测 Claude…", tone: "busy" });
  assert.equal(claudeState(status({ connected: true }), null).tone, "ok");
  assert.equal(claudeState(status({ claudeRunning: true }), null).tone, "warn");
  assert.equal(claudeState(status(), null).text, "未启动");
  assert.equal(claudeState(status(), "launch").text, "正在启动…");
  assert.equal(claudeState(status({ supported: false }), null).text, "没有找到 Claude Desktop");
});

test("启动前清单按顺序列出缺的步骤", () => {
  const ready = { ...emptyProfile(), baseUrl: "https://a.example", model: "m" };
  assert.deepEqual(setupSteps(status(), ready), []);
  assert.deepEqual(setupSteps(status({ caTrusted: false, nodeAvailable: false }), null).map((step) => step.id), ["upstream", "node", "trust"]);
  // 没认出 Claude 时缺 Node 的提示也要在（#46）。
  assert.deepEqual(setupSteps(status({ supported: false, nodeAvailable: false }), ready).map((step) => step.id), ["node"]);
  // 第三方模式不经代理：不要求信任证书。
  assert.deepEqual(setupSteps(status({ caTrusted: false, config: { ...status().config, threePMode: true } }), null).map((step) => step.id), ["upstream"]);
});

test("窗口显示", () => {
  assert.equal(formatWindow(null), "200k");
  assert.equal(formatWindow(1_000_000), "1M");
  assert.equal(formatWindow(1_100_000), "1.1M");
  assert.equal(formatWindow(400_000), "400k");
});

test("改 Claude 显示名只提交本次补丁", () => {
  const app = readFileSync(new URL("./ClaudeMomApp.tsx", import.meta.url), "utf8");
  assert.match(app, /invoke<CommandResult<ClaudeStatus>>\("claude_local_configure_patch", \{ patch \}\)/);
});

test("前端调用的命令都在后端注册了", () => {
  const app = readFileSync(new URL("./ClaudeMomApp.tsx", import.meta.url), "utf8");
  const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  // 命令名有的直接传给 invoke，有的经 bookCall 转一手：按字面量收。
  const called = new Set([...app.matchAll(/"(claude_(?:mom|local)_[a-z_]+)"/g)].map((match) => match[1]));
  assert.ok(called.size >= 9, [...called].join(","));
  for (const command of called) assert.ok(new RegExp(`::${command},`).test(lib), `${command} 没有注册`);
});

test("recorded template versions are labelled by build date and id", () => {
  const label = templateLabel({ build: "a4ced7f85b", builtAt: 1794603257 });
  assert.match(label, /^2026-11-1[34] · a4ced7f85b$/);
  assert.equal(templateLabel({ build: "x1", builtAt: null }), "x1");
});

test("扩展版本按语义化版本比较", () => {
  const ordered = ["0.9.10", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
  for (let index = 1; index < ordered.length; index++) {
    assert.equal(compareVersions(ordered[index], ordered[index - 1]), 1, `${ordered[index]} > ${ordered[index - 1]}`);
    assert.equal(compareVersions(ordered[index - 1], ordered[index]), -1);
  }
  assert.equal(compareVersions("1.0.0+build.5", "1.0.0"), 0);
  assert.equal(compareVersions("abc", "1.0.0"), 0);
});

const field = (extra: Partial<ExtensionConfigField>): ExtensionConfigField => ({
  key: "x", type: "string", title: "X", description: "", default: "", options: [], secret: false, ...extra,
});

test("extension config inputs round-trip through text and say what is wrong", () => {
  assert.equal(localizedText({ en: "Minutes", zh: "分钟" }), "分钟");
  assert.equal(localizedText({ en: "Minutes" }), "Minutes");
  assert.equal(localizedText("T"), "T");
  assert.equal(localizedText(null), "");

  const number = field({ type: "number", title: { zh: "分钟" }, min: 1, max: 60 });
  assert.deepEqual(parseConfigInput(number, configInputText(number, 25)), { value: 25 });
  assert.deepEqual(parseConfigInput(number, ""), { error: "「分钟」要填数字" });
  assert.deepEqual(parseConfigInput(number, "0"), { error: "「分钟」不能小于 1" });
  assert.deepEqual(parseConfigInput(number, "61"), { error: "「分钟」不能大于 60" });
  assert.deepEqual(parseConfigInput(field({ type: "boolean" }), "true"), { value: true });
  const select = field({ type: "select", options: [{ value: 1, label: "一" }, { value: "b", label: "B" }] });
  assert.deepEqual(parseConfigInput(select, "1"), { value: 1 }, "选项的值保留原来的类型");
  assert.ok("error" in parseConfigInput(select, "c"));
  const list = field({ type: "array" });
  assert.equal(configInputText(list, undefined), "[]");
  assert.deepEqual(parseConfigInput(list, configInputText(list, ["a", "b"])), { value: ["a", "b"] });
  assert.ok("error" in parseConfigInput(list, "{}"));
  assert.ok("error" in parseConfigInput(field({ type: "object" }), "[1]"));
  assert.ok("error" in parseConfigInput(field({ type: "object" }), "{bad"));

  const schema = [number, field({ key: "token", secret: true }), field({ key: "untouched" })];
  assert.deepEqual(configValues(schema, { x: "5", token: SECRET_MASK }), { values: { x: 5, token: SECRET_MASK } });
  assert.deepEqual(configValues(schema, { x: "abc", token: "" }), { error: "「分钟」要填数字" });
});

import { encodeQr, qrSvgData } from "./qr.ts";

test("the extension row says how a codexpp package is doing in the Claude page", () => {
  const item = (extra: Partial<ExtensionInfo>): ExtensionInfo => ({
    id: "demo", name: "Demo", version: "1.0.0", author: "", description: "", builtin: false, enabled: true, error: null,
    format: "codexpp", capabilities: ["page"], notes: [], configSchema: [], config: {}, runtime: null, ...extra,
  });
  const runtime = (extra: object) => ({ status: "loaded" as const, error: "", unsupported: [], loadedAt: "", ...extra });
  assert.equal(extensionRuntimeNote(item({ format: "manifest" })), null);
  assert.equal(extensionRuntimeNote(item({ enabled: false })), null);
  assert.equal(extensionRuntimeNote(item({ error: "bad" })), null);
  assert.equal(extensionRuntimeNote(item({}))?.tone, "muted");
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({}) })), { tone: "ok", text: "已加载" });
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({ status: "failed", error: "SyntaxError: x\n    at y" }) })), { tone: "error", text: "加载失败：SyntaxError: x" });
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({ error: "page: boom" }) })), { tone: "error", text: "已加载，运行中出错：page: boom" });
  assert.match(extensionRuntimeNote(item({ runtime: runtime({ unsupported: ["registerComposerAction"] }) }))!.text, /registerComposerAction/);
});

test("QR encoder produces valid ISO 18004 matrices with finder/timing patterns and SVG paths", () => {
  const url = "http://192.168.1.42:54321/#pair=abcDEF1234567890";
  const qr = encodeQr(url);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.ok(qr.version >= 2 && qr.version <= 10);
  // Top-left 7x7 finder outer border and 3x3 center
  for (let i = 0; i < 7; i++) {
    assert.equal(qr.modules[0][i], true);
    assert.equal(qr.modules[6][i], true);
    assert.equal(qr.modules[i][0], true);
    assert.equal(qr.modules[i][6], true);
  }
  assert.equal(qr.modules[3][3], true);
  // Dark module at (size - 8, 8)
  assert.equal(qr.modules[qr.size - 8][8], true);
  // Timing pattern alternates
  assert.equal(qr.modules[6][8], true);
  assert.equal(qr.modules[6][9], false);
  const svg = qrSvgData(url, 2);
  assert.equal(svg.viewBoxSize, qr.size + 4);
  assert.ok(svg.path.startsWith("M2,2h1v1h-1z"));
});

const linuxDualCapabilities: ClaudeCapabilities = {
  platform: "linux",
  profileBlocked: false,
  supportsOneP: true,
  supportsExtensions: true,
  supportsLocalization: true,
  supportsDictation: false,
  supportsNativeDesktop: false,
  canLaunchThreeP: true,
  canLaunchOneP: true,
};

const nativeDesktopCapabilities: ClaudeCapabilities = {
  platform: "macos",
  profileBlocked: false,
  supportsOneP: true,
  supportsExtensions: true,
  supportsLocalization: true,
  supportsDictation: true,
  supportsNativeDesktop: true,
  canLaunchThreeP: true,
  canLaunchOneP: true,
};

const threePOnlyCapabilities: ClaudeCapabilities = {
  platform: "linux",
  profileBlocked: false,
  supportsOneP: false,
  supportsExtensions: false,
  supportsLocalization: false,
  supportsDictation: false,
  supportsNativeDesktop: false,
  canLaunchThreeP: true,
  canLaunchOneP: false,
};

test("settingsVisibility gates Linux 1p/3p cleanly and preserves macOS/Windows v0.1.16 layout", () => {
  // Linux 1p（录制版）：启用能力页、汉化、会话与模型、手机遥控、会话、模拟账号、证书；隐藏语音与原生桌面特性。
  assert.deepEqual(
    settingsVisibility(status({ capabilities: linuxDualCapabilities, config: { ...status().config, threePMode: false } })),
    {
      fullMode: true, recordedMode: true, capabilitiesTab: true, localization: true, voice: false,
      nativeDesktop: false, desktopBehavior: true, remoteControl: true, sessions: true,
      accountAppearance: true, certificates: true,
    },
  );
  // Linux 3p（本机版 / gatewayOnly）：隐藏 desktopBehavior、remoteControl 与模拟账号避免空卡片，保留会话与证书管理。
  assert.deepEqual(
    settingsVisibility(status({ capabilities: linuxDualCapabilities, config: { ...status().config, threePMode: true } })),
    {
      fullMode: true, recordedMode: false, capabilitiesTab: true, localization: true, voice: false,
      nativeDesktop: false, desktopBehavior: false, remoteControl: false, sessions: true,
      accountAppearance: false, certificates: true,
    },
  );
  // 兜底的纯 3p 能力组合保持全关。
  assert.deepEqual(
    settingsVisibility(status({ capabilities: threePOnlyCapabilities, config: { ...status().config, threePMode: false } })),
    {
      fullMode: false, recordedMode: false, capabilitiesTab: false, localization: false, voice: false,
      nativeDesktop: false, desktopBehavior: false, remoteControl: false, sessions: false,
      accountAppearance: false, certificates: false,
    },
  );
  // macOS / Windows 1p 与 3p 保持全部区块（含手机遥控、启动与接管、模拟账号）。
  for (const capabilities of [undefined, nativeDesktopCapabilities, { ...nativeDesktopCapabilities, platform: "windows" }]) {
    assert.deepEqual(
      settingsVisibility(status({ capabilities, config: { ...status().config, threePMode: false } })),
      {
        fullMode: true, recordedMode: true, capabilitiesTab: true, localization: true, voice: true,
        nativeDesktop: true, desktopBehavior: true, remoteControl: true, sessions: true,
        accountAppearance: true, certificates: true,
      },
    );
    assert.deepEqual(
      settingsVisibility(status({ capabilities, config: { ...status().config, threePMode: true } })),
      {
        fullMode: true, recordedMode: false, capabilitiesTab: true, localization: true, voice: true,
        nativeDesktop: true, desktopBehavior: true, remoteControl: true, sessions: true,
        accountAppearance: true, certificates: true,
      },
    );
  }
  assert.deepEqual(
    settingsVisibility(status({ capabilities: { ...nativeDesktopCapabilities, supportsDictation: false } })),
    {
      fullMode: true, recordedMode: true, capabilitiesTab: true, localization: true, voice: false,
      nativeDesktop: true, desktopBehavior: true, remoteControl: true, sessions: true,
      accountAppearance: true, certificates: true,
    },
  );
});

test("supportsOneP, sideModeLabel, and countUnlockedCapabilities avoid startup flashes and count platform-supported flags", () => {
  assert.equal(supportsOneP(undefined, null), false);
  assert.equal(supportsOneP("linux", null), true);
  assert.equal(supportsOneP("macos", null), true);
  assert.equal(supportsOneP("windows", null), true);
  assert.equal(supportsOneP("macos", status({ capabilities: threePOnlyCapabilities })), false);
  assert.equal(supportsOneP(undefined, status({ capabilities: nativeDesktopCapabilities })), true);
  assert.equal(supportsOneP(undefined, status({ capabilities: linuxDualCapabilities })), true);

  assert.equal(sideModeLabel(undefined, null), "");
  assert.equal(sideModeLabel("linux", null), "");
  assert.equal(sideModeLabel("macos", null), "");
  assert.equal(sideModeLabel("windows", null), "");
  assert.equal(sideModeLabel("linux", status({ capabilities: linuxDualCapabilities, config: { ...status().config, threePMode: false } })), LINUX_ONE_P_MODE_LABEL);
  assert.equal(sideModeLabel("linux", status({ capabilities: linuxDualCapabilities, config: { ...status().config, threePMode: true } })), LINUX_MODE_LABEL);
  assert.equal(sideModeLabel("macos", status({ config: { ...status().config, threePMode: true } })), "本机版（3P）");
  assert.equal(sideModeLabel("windows", status({ config: { ...status().config, threePMode: false } })), "录制版（登录模式）");
  assert.equal(sideModeLabel(undefined, status({ capabilities: threePOnlyCapabilities })), LINUX_MODE_LABEL);
  assert.equal(sideModeLabel(undefined, status({ capabilities: nativeDesktopCapabilities, config: { ...status().config, threePMode: true } })), "本机版（3P）");
  assert.equal(sideModeLabel("macos", status({ capabilities: threePOnlyCapabilities })), LINUX_MODE_LABEL);

  const loadedConfig = {
    ...status().config,
    localization: true, voiceInput: true, cowork: true, hubHome: true, computerUse: true,
    quickWrite: true, simulator: true, artifactApps: true, builtinBrowser: true, sideSessions: true, remoteControl: true,
  };
  assert.equal(countUnlockedCapabilities(loadedConfig, false), 0);
  assert.equal(countUnlockedCapabilities(loadedConfig, true), 11);

  // Linux 1p 仅统计本平台支持的 5 项能力（localization、hubHome、builtinBrowser、sideSessions、remoteControl）。
  const linuxOnePVis = settingsVisibility(status({ capabilities: linuxDualCapabilities, config: loadedConfig }));
  assert.equal(countUnlockedCapabilities(loadedConfig, linuxOnePVis), 5);
  assert.equal(countUnlockedCapabilities(status().config, linuxOnePVis), 2); // 默认 localization + hubHome
  // Linux 3p（gatewayOnly）所有登录态/实验能力暂停，计数为 0。
  const linuxThreePConfig = { ...loadedConfig, threePMode: true };
  const linuxThreePVis = settingsVisibility(status({ capabilities: linuxDualCapabilities, config: linuxThreePConfig }));
  assert.equal(countUnlockedCapabilities(linuxThreePConfig, linuxThreePVis), 0);
});

test("Linux 1p+3p deduplicates upstream/trust warnings and preserves independent diagnostics", () => {
  const linux = status({ caTrusted: false, capabilities: { ...linuxDualCapabilities, canLaunchOneP: false } });
  const steps = setupSteps(linux, null);
  assert.deepEqual(steps.map((step) => step.id), ["upstream", "trust"]);
  assert.equal(showStatusWarning({ ...linux, warning: "需要上游", warningIsUpstream: true }, steps), false);
  assert.equal(showStatusWarning({ ...linux, warning: "首次使用需要准备并信任本地证书" }, steps), false);
  // 即使 supportsOneP 为 true，独立的 Linux 诊断（app.asar、Profile 占用）也不能被引导项吞掉。
  assert.equal(showStatusWarning({ ...linux, warning: "无法读取 app.asar" }, steps), true);
  assert.equal(showStatusWarning({ ...linux, warning: "Profile 正由另一管理器使用", capabilities: { ...linuxDualCapabilities, profileBlocked: true } }, steps), true);
  assert.equal(showStatusWarning({ ...linux, warning: "需要上游", warningIsUpstream: true }, []), true);
});

test("Linux 1p/3p 切换、NSS 证书就绪、阻塞原因与左下角模式标记", () => {
  const upstream = { ...emptyProfile(), baseUrl: "https://api.example.com", model: "test" };
  const untrustedOneP = status({
    caTrusted: false,
    capabilities: { ...linuxDualCapabilities, canLaunchOneP: false, onePBlockReason: "首次使用需要信任本地证书" },
  });
  // Linux 1p 未信任 NSS 证书：给出 trust 引导，不可启动，左下角显示 1p 模式。
  assert.equal(LINUX_ONE_P_MODE_LABEL, "Linux 录制版（1p 模式）");
  assert.equal(LINUX_MODE_LABEL, "Linux 本机版（3p 模式）");
  assert.equal(sideModeLabel("linux", untrustedOneP), LINUX_ONE_P_MODE_LABEL);
  assert.equal(sideModeLabel("linux", null), "");
  assert.deepEqual(setupSteps(untrustedOneP, upstream).map((step) => step.id), ["trust"]);
  assert.equal(desktopLaunchReady(untrustedOneP), false);
  assert.equal(launchBlockReason(untrustedOneP), "首次使用需要信任本地证书");
  assert.equal(showVoiceSettings(untrustedOneP), false);
  assert.equal(showVoiceSettings(status()), true);

  // 缺少 certutil 等额外 1p 阻塞原因时，不吞掉说明。
  const missingCertutil = status({
    caTrusted: false,
    capabilities: { ...linuxDualCapabilities, canLaunchOneP: false, onePBlockReason: "未找到 certutil，请安装 libnss3-tools" },
  });
  assert.deepEqual(setupSteps(missingCertutil, upstream).map((step) => step.id), ["trust", "block"]);
  assert.equal(launchBlockReason(missingCertutil), "未找到 certutil，请安装 libnss3-tools");

  // 旧 XDG 证书库仍信任（caRevocable）时，1p 启动门控仍严格依赖当前活跃证书库的 caTrusted。
  const legacyUntrustedWithRevocable = status({
    caReady: true,
    caTrusted: false,
    caRevocable: true,
    capabilities: { ...linuxDualCapabilities, canLaunchOneP: false, onePBlockReason: "首次使用需要信任本地证书" },
  });
  assert.equal(desktopLaunchReady(legacyUntrustedWithRevocable), false);
  assert.deepEqual(setupSteps(legacyUntrustedWithRevocable, upstream).map((step) => step.id), ["trust"]);

  // 信任 NSS 证书后，1p 可启动。
  const readyOneP = status({ caTrusted: true, capabilities: linuxDualCapabilities });
  assert.deepEqual(setupSteps(readyOneP, upstream), []);
  assert.equal(desktopLaunchReady(readyOneP), true);
  assert.equal(launchBlockReason(readyOneP), undefined);

  // 切到 Linux 3p 模式后无需 NSS 证书，即可启动，左下角切为 3p 模式。
  const linuxThreeP = { ...untrustedOneP, config: { ...untrustedOneP.config, threePMode: true } };
  assert.equal(sideModeLabel("linux", linuxThreeP), LINUX_MODE_LABEL);
  assert.deepEqual(setupSteps(linuxThreeP, { ...upstream, apiFormat: "openai_responses", baseUrl: "https://provider.example/v1" }), []);
  assert.equal(desktopLaunchReady(linuxThreeP), true);

  // app.asar 无法读取时（canLaunchOneP / canLaunchThreeP 为 false），即使已信任证书也不能启动。
  const unreadableOneP = status({
    caTrusted: true,
    version: "",
    capabilities: { ...linuxDualCapabilities, canLaunchOneP: false, canLaunchThreeP: false, onePBlockReason: "无法读取 app.asar", threePBlockReason: "无法读取 app.asar" },
  });
  assert.equal(desktopLaunchReady(unreadableOneP), false);
  assert.equal(launchBlockReason(unreadableOneP), "无法读取 app.asar");
  assert.deepEqual(setupSteps(unreadableOneP, upstream).map((step) => step.id), ["block"]);
  assert.equal(desktopLaunchReady({ ...unreadableOneP, config: { ...unreadableOneP.config, threePMode: true } }), false);

  // status.warning 已展示具体的 app.asar 诊断时，setupSteps 不再重复添加通用 block 提示。
  const unreadableWithWarning = { ...unreadableOneP, warning: "无法打开 /usr/lib/claude-desktop/resources/app.asar：权限不足" };
  assert.deepEqual(setupSteps(unreadableWithWarning, upstream), []);
  assert.equal(showStatusWarning(unreadableWithWarning, setupSteps(unreadableWithWarning, upstream)), true);

  // Profile 占用与待恢复保护。
  const blocked = { ...readyOneP, localProcess: false, capabilities: { ...linuxDualCapabilities, profileBlocked: true } };
  assert.equal(desktopLaunchReady(blocked), false);
  assert.equal(launchBlockReason(blocked), "Claude 配置正被占用或暂不可用");
  assert.deepEqual(claudeState(blocked, null), { text: "Claude 配置暂不可用", tone: "warn" });
  assert.equal(desktopLaunchReady({ ...readyOneP, pendingProfileRestore: true }), false);
  assert.equal(claudeState({ ...readyOneP, pendingProfileRestore: true }, null).text, "需要停止并恢复 Claude 配置");
  assert.deepEqual(
    claudeState({ ...readyOneP, pendingProfileRestore: true, running: true, localProcess: false }, null),
    { text: "需要停止并恢复 Claude 配置", tone: "warn" },
  );
  assert.deepEqual(
    claudeState({ ...readyOneP, pendingProfileRestore: true, running: true, claudeRunning: true, localProcess: true }, null),
    { text: "运行中", tone: "ok" },
  );
});

test("Extensions page is driven by supportsExtensions capability across all desktop platforms", () => {
  const failedStatus = null;
  assert.equal(extensionsPage(platformForStatus(undefined, failedStatus)).kind, "loading");
  for (const platform of ["macos", "windows", "linux"]) {
    assert.equal(extensionsPage(platformForStatus(platform, failedStatus)).kind, "manager");
    assert.equal(extensionsPage(platform, true).kind, "manager");
    assert.deepEqual(extensionsPage(platform, false), {
      kind: "notice", hint: "当前模式使用 Claude 自带的界面，不加载 ClaudeMom 扩展。",
    });
  }
  assert.equal(extensionsPage(undefined, true).kind, "manager");
  assert.equal(extensionsPage(undefined, false).kind, "notice");
});

test("listenAutoTakeover follows supportsNativeDesktop capability instead of platform string alone", () => {
  assert.equal(listenAutoTakeover(undefined, null), false);
  assert.equal(listenAutoTakeover("linux", null), false);
  assert.equal(listenAutoTakeover("linux", status({ capabilities: linuxDualCapabilities })), false);
  assert.equal(listenAutoTakeover("linux", status({ capabilities: threePOnlyCapabilities })), false);
  assert.equal(listenAutoTakeover("macos", null), true);
  assert.equal(listenAutoTakeover("windows", null), true);
  assert.equal(listenAutoTakeover("macos", status({ capabilities: nativeDesktopCapabilities })), true);
  assert.equal(listenAutoTakeover("macos", status({ capabilities: { ...nativeDesktopCapabilities, supportsNativeDesktop: false } })), false);
  assert.equal(listenAutoTakeover("macos", status({ capabilities: { ...nativeDesktopCapabilities, supportsOneP: false } })), false);
});

test("localCaControls covers secondary-DB revocable, partial-cert-loss, trusted, untrusted, and unready states", () => {
  const upstream = { ...emptyProfile(), baseUrl: "https://api.example.com", model: "test" };

  // 仅副库（旧 XDG NSS 库）仍信任：允许同时信任新库与撤销旧库，且 1p 启动仍被 caTrusted=false 拦截。
  const secondaryRevocable = status({
    caReady: true,
    caTrusted: false,
    caRevocable: true,
    capabilities: { ...linuxDualCapabilities, canLaunchOneP: false, onePBlockReason: "首次使用需要信任本地证书" },
  });
  assert.deepEqual(localCaControls(secondaryRevocable), {
    label: "旧证书库仍信任",
    showPrepare: false,
    showTrust: true,
    showUntrust: true,
  });
  assert.equal(desktopLaunchReady(secondaryRevocable), false);
  assert.equal(launchBlockReason(secondaryRevocable), "首次使用需要信任本地证书");
  assert.deepEqual(setupSteps(secondaryRevocable, upstream).map((step) => step.id), ["trust"]);

  // 即使后端标记可启动，当前库未获信任时也不能启动 1p。
  const untrusted = { ...secondaryRevocable, capabilities: linuxDualCapabilities };
  assert.equal(desktopLaunchReady(untrusted), false);

  // 仅缺少 server.crt 等证书文件时，当前库也可能仍可撤销。
  const partial = { ...untrusted, caReady: false };
  assert.equal(desktopLaunchReady(partial), false);
  assert.deepEqual(localCaControls(partial), {
    label: "本地证书不完整，仍可取消信任",
    showPrepare: true,
    showTrust: true,
    showUntrust: true,
  });

  // 当前活跃库已信任（含旧后端未传 caRevocable 时）：只显示取消信任。
  assert.deepEqual(localCaControls({ caReady: true, caTrusted: true, caRevocable: true }), {
    label: "证书已信任",
    showPrepare: false,
    showTrust: false,
    showUntrust: true,
  });
  assert.deepEqual(localCaControls({ caReady: true, caTrusted: true }), {
    label: "证书已信任",
    showPrepare: false,
    showTrust: false,
    showUntrust: true,
  });

  // 已准备但任何库都未信任：只显示信任。
  assert.deepEqual(localCaControls({ caReady: true, caTrusted: false, caRevocable: false }), {
    label: "证书未信任",
    showPrepare: false,
    showTrust: true,
    showUntrust: false,
  });

  // 未准备且未信任：显示准备和信任，不显示取消信任。
  assert.deepEqual(localCaControls({ caReady: false, caTrusted: false, caRevocable: false }), {
    label: "证书未准备",
    showPrepare: true,
    showTrust: true,
    showUntrust: false,
  });
});
