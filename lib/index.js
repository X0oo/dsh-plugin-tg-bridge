// dsh-plugin-tg-bridge: DSH <-> Telegram bridge as a Cordis profile plugin (DSH 0.4.x).
//
// Architecture (DSH 0.4.0-rc.2+):
//   - package.json declares dsh.bundle.patch + dsh.client + locale/*.json + icon.svg
//   - Config schema uses @deepseek-ai/schemastery with .volatile() fields so
//     dsh-settings and the Plugins page UI edit configuration live without restart.
//   - The bridge talks directly to DSH Host services in-process (sessionController,
//     sessions, agents, modelController, agentPresets, permissionPresets, settings)
//     and hooks session/event, approval/request, and user-questions/request natively.
//   - Works identically in both `dsh web` and `dsh desktop` profiles.
//
// Configuration priority (highest wins):
//   env vars (TG_*) > volatile plugin Config (Plugins page / cordis.patch.yml) > defaults.

import z from "@deepseek-ai/schemastery";
import { dshHomePath } from "./home-local.js";
import { Bridge } from "./bridge.js";

const name = "tg-bridge";

/** Local-time log stamp (server-local, no UTC Z suffix). */
function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const DEFAULTS = {
  botToken: "",
  allowedChat: "",
  allowedUsers: [],
  adminChatIds: [],
  askerRequired: true,
  tgApiBase: "https://api.telegram.org",
  pollTimeoutSeconds: 25,
  stateFile: dshHomePath("tg-bridge-state.json"),
  turnTimeoutMs: 10 * 60 * 1000,
  tgTimeoutMs: 30000,
  dshTimeoutMs: 15000,
};

/** Read one env var; empty string counts as unset. */
function fromEnv(envName) {
  const v = process.env[envName];
  return v !== undefined && v !== "" ? v : undefined;
}

/** Env overrides win over every other source (tokens never need to enter files). */
function envOverrides() {
  const o = {};
  const s = (env, key) => { const v = fromEnv(env); if (v !== undefined) o[key] = v; };
  const n = (env, key) => { const v = fromEnv(env); if (v !== undefined && Number.isFinite(Number(v))) o[key] = Number(v); };
  s("TG_BOT_TOKEN", "botToken");
  s("TG_ALLOWED_CHAT", "allowedChat");
  s("TG_API_BASE", "tgApiBase");
  n("TG_POLL_TIMEOUT_SECONDS", "pollTimeoutSeconds");
  s("TG_STATE_FILE", "stateFile");
  n("TG_TURN_TIMEOUT_MS", "turnTimeoutMs");
  n("TG_TG_TIMEOUT_MS", "tgTimeoutMs");
  n("TG_DSH_TIMEOUT_MS", "dshTimeoutMs");
  return o;
}

/** Unwrap a Cordis Volatile<T> reference or pass through a plain value. */
function readVolatile(v) {
  return v !== null && typeof v === "object" && typeof v.get === "function" ? v.get() : v;
}

/** Read a plain snapshot of all Config fields. */
function readConfig(config) {
  const raw = {};
  for (const key of Object.keys(DEFAULTS)) {
    const val = readVolatile(config?.[key]);
    if (val !== undefined) raw[key] = val;
  }
  return raw;
}

/**
 * Live plugin Config schema projected by @deepseek-ai/dsh-settings.
 * Note: botToken omits .default("") so redactSecrets accurately reports
 * set=false when unset and set=true once configured.
 */
const Config = z.object({
  botToken: z.string().role("secret").volatile(),
  allowedChat: z.string().default(DEFAULTS.allowedChat).volatile(),
  allowedUsers: z.array(z.object({
    chatId: z.union([z.string(), z.number()]),
    label: z.string().required(false),
  })).default([]).volatile(),
  adminChatIds: z.array(z.union([z.string(), z.number()])).default([]).volatile(),
  askerRequired: z.boolean().default(DEFAULTS.askerRequired).volatile(),
  tgApiBase: z.string().default(DEFAULTS.tgApiBase).volatile(),
  pollTimeoutSeconds: z.number().default(DEFAULTS.pollTimeoutSeconds).volatile(),
  stateFile: z.string().default(DEFAULTS.stateFile).volatile(),
  turnTimeoutMs: z.number().default(DEFAULTS.turnTimeoutMs).volatile(),
  tgTimeoutMs: z.number().default(DEFAULTS.tgTimeoutMs).volatile(),
  dshTimeoutMs: z.number().default(DEFAULTS.dshTimeoutMs).volatile(),
});

function apply(ctx, config = {}) {
  let bridge = null;
  let built = false;
  const log = (...a) => console.log(ts(), "[tg-bridge]", ...a);

  // This bundle provides its own Plugins page settings card (lib/client.js).
  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), "tg-bridge: settings presentation");
  });

  // Fields whose change must recreate the bridge (token, API base, polling,
  // timeouts, state file). Access-only changes (allowedUsers, allowedChat,
  // adminChatIds, askerRequired) apply in place without restarting getUpdates.
  const CORE_KEYS = ["botToken", "tgApiBase", "pollTimeoutSeconds", "stateFile", "turnTimeoutMs", "tgTimeoutMs", "dshTimeoutMs"];

  const build = () => {
    const merged = { ...DEFAULTS, ...readConfig(config), ...envOverrides() };
    merged.botToken = String(merged.botToken ?? "");
    merged.allowedChat = String(merged.allowedChat ?? "");
    merged.allowedUsers = Array.isArray(merged.allowedUsers) ? merged.allowedUsers : [];
    merged.adminChatIds = Array.isArray(merged.adminChatIds) ? merged.adminChatIds : [];
    merged.tgApiBase = String(merged.tgApiBase || DEFAULTS.tgApiBase).replace(/\/+$/, "");

    const hasAnyChat = !!merged.allowedChat || merged.allowedUsers.length > 0;
    if (!merged.botToken || !hasAnyChat) {
      if (built) log("botToken or authorized chat missing — bridge stopped; configure in Plugins page or env");
      try { bridge?.stop(); } catch {}
      bridge = null;
      return;
    }

    if (bridge && CORE_KEYS.every((k) => bridge.config[k] === merged[k])) {
      bridge.applyAccessConfig(merged);
      built = true;
      return;
    }

    try { bridge?.stop(); } catch {}
    bridge = new Bridge(merged, ctx);
    bridge.start();
    built = true;
    log("bridge running (chats=", [...bridge.chats].length, "api=", merged.tgApiBase, "poll=", merged.pollTimeoutSeconds, "s)");
  };

  // Hook DSH 0.4.x Host events and interactive waterfalls directly in-process.
  ctx.on("session/event", (session, event) => {
    if (!bridge) return;
    void bridge.onSessionEvent(session, event);
  }, { global: true });

  ctx.on("approval/request", (req, next) => {
    if (!bridge) return next();
    return bridge.onApprovalRequest(req, next);
  }, { global: true, prepend: true });

  ctx.on("user-questions/request", (req, next) => {
    if (!bridge) return next();
    return bridge.onUserQuestionRequest(req, next);
  }, { global: true, prepend: true });

  // Live volatile config updates (from Plugins UI or TG admin commands).
  ctx.on("loader/volatile-update", () => {
    try { build(); } catch (e) { log("reconfigure failed:", e?.message ?? e); }
  });

  // Initial startup.
  try { build(); } catch (e) { log("initial build failed:", e?.message ?? e); }

  ctx.effect(() => () => {
    try { bridge?.stop(); } catch {}
    bridge = null;
  }, "tg-bridge: lifecycle");
}

export { apply, Config, name };
