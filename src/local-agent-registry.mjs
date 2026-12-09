import fs from "node:fs";
import path from "node:path";
import { relayFailure, relayPaths } from "./background-relay-config.mjs";
import { assertPrivateRelayFile } from "./background-relay-storage.mjs";
import { readRegularConfigFile } from "./project-policy.mjs";

export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ADAPTER_TYPES = Object.freeze(["codex-desktop", "claude-desktop", "antigravity-desktop", "builtin-cli", "stdio-cli"]);
const BUILTIN_CLI_PROVIDERS = Object.freeze(["codex", "claude", "antigravity"]);
const AUTH_PROBE_MODES = Object.freeze(["none", "status_only", "runtime_only"]);
const FORBIDDEN_CREDENTIAL_KEYS = new Set(["token", "apikey", "api_key", "secret", "password", "accountid", "account_id", "credentials", "auth", "oauth"]);
const MAX_AGENTS = 128;

export function isValidAgentId(value) {
  return typeof value === "string" && AGENT_ID_PATTERN.test(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertNoCredentialKeys(value, location) {
  if (!isPlainObject(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      throw relayFailure("AGENTS_CONFIG_CREDENTIAL_FORBIDDEN", `Credential field "${key}" is forbidden in ${location}; the bridge does not bind accounts or store credentials`);
    }
    if (isPlainObject(nested)) assertNoCredentialKeys(nested, `${location}.${key}`);
  }
}

export function agentsConfigPath({ env = process.env, relayRoot } = {}) {
  if (env.AGENT_BRIDGE_AGENTS_CONFIG !== undefined) {
    const raw = String(env.AGENT_BRIDGE_AGENTS_CONFIG);
    if (!raw.trim() || !path.isAbsolute(raw) || raw.includes("\0")) {
      throw relayFailure("AGENTS_CONFIG_INVALID", "AGENT_BRIDGE_AGENTS_CONFIG must be an absolute path");
    }
    return path.resolve(raw);
  }
  const base = relayRoot ? path.resolve(relayRoot) : relayPaths(env).root;
  return path.join(base, "agents.json");
}

function defaultCapabilitiesFor(adapterType) {
  const desktop = adapterType.endsWith("-desktop");
  return Object.freeze({
    nativeUiVisible: desktop,
    canQueue: true,
    canWakeOrResume: !desktop,
    canReceiveCallback: desktop,
    supportsSteer: false,
    authProbeMode: desktop ? "none" : "runtime_only",
  });
}

export function defaultAgentsConfig() {
  const builtins = {};
  for (const name of BUILTIN_CLI_PROVIDERS) {
    for (const [agentId, adapterType] of [[`${name}-desktop`, `${name}-desktop`], [name, "builtin-cli"]]) {
      builtins[agentId] = {
        agentId, enabled: true, locality: "local", hostId: "local", adapterType, executable: null,
        ...(adapterType === "builtin-cli" ? { builtinProvider: name } : {}),
        capabilities: defaultCapabilitiesFor(adapterType),
      };
    }
  }
  return builtins;
}

function normalizeCapabilities(input, adapterType, agentId) {
  const defaults = defaultCapabilitiesFor(adapterType);
  if (input === undefined) return defaults;
  if (!isPlainObject(input)) throw relayFailure("AGENTS_CONFIG_INVALID", `Invalid capabilities for agent "${agentId}"`);
  const merged = { ...defaults };
  for (const flag of ["nativeUiVisible", "canQueue", "canWakeOrResume", "canReceiveCallback", "supportsSteer"]) {
    if (input[flag] !== undefined) {
      if (typeof input[flag] !== "boolean") throw relayFailure("AGENTS_CONFIG_INVALID", `Capability "${flag}" for "${agentId}" must be a boolean`);
      merged[flag] = input[flag];
    }
  }
  if (input.authProbeMode !== undefined) {
    if (!AUTH_PROBE_MODES.includes(input.authProbeMode)) throw relayFailure("AGENTS_CONFIG_INVALID", `Invalid authProbeMode for "${agentId}"`);
    merged.authProbeMode = input.authProbeMode;
  }
  return Object.freeze(merged);
}

function validateStringArray(value, label, { allowEmpty = true } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.some(item => typeof item !== "string" || item.includes("\0"))) {
    throw relayFailure("AGENTS_CONFIG_INVALID", `${label} must be an array of safe strings`);
  }
  return Object.freeze([...value]);
}

function normalizeAgentEntry(agentId, raw, baseEntry = null) {
  if (!isValidAgentId(agentId)) throw relayFailure("AGENTS_CONFIG_INVALID", `Invalid agentId "${agentId}"`);
  if (!isPlainObject(raw)) throw relayFailure("AGENTS_CONFIG_INVALID", `Agent "${agentId}" entry must be an object`);
  assertNoCredentialKeys(raw, `agents.${agentId}`);

  const locality = raw.locality ?? baseEntry?.locality ?? "local";
  if (locality !== "local") {
    throw relayFailure("REMOTE_TRANSPORT_UNSUPPORTED", `Agent "${agentId}" uses locality "${locality}"; only local agents are supported in this release`);
  }
  const hostId = raw.hostId ?? baseEntry?.hostId ?? "local";
  if (hostId !== "local") {
    throw relayFailure("REMOTE_TRANSPORT_UNSUPPORTED", `Agent "${agentId}" targets host "${hostId}"; only local hostId is supported in this release`);
  }

  const adapterType = raw.adapterType ?? baseEntry?.adapterType;
  if (!ADAPTER_TYPES.includes(adapterType)) {
    throw relayFailure("AGENTS_CONFIG_INVALID", `Agent "${agentId}" has unsupported adapterType "${adapterType}"`);
  }

  const enabled = raw.enabled ?? baseEntry?.enabled ?? true;
  if (typeof enabled !== "boolean") throw relayFailure("AGENTS_CONFIG_INVALID", `Agent "${agentId}".enabled must be a boolean`);

  const executable = raw.executable !== undefined ? raw.executable : (baseEntry?.executable ?? null);
  const base = { agentId, enabled, locality: "local", hostId: "local", adapterType, executable };
  const capabilities = normalizeCapabilities(raw.capabilities, adapterType, agentId);
  const list = (key, fallback) => raw[key] !== undefined ? validateStringArray(raw[key], `agents.${agentId}.${key}`) : (baseEntry?.[key] ?? Object.freeze(fallback));
  if (adapterType === "stdio-cli") {
    if (typeof executable !== "string" || !path.isAbsolute(executable) || executable.includes("\0")) {
      throw relayFailure("AGENTS_CONFIG_INVALID", `stdio-cli agent "${agentId}" requires an absolute executable path`);
    }
    const promptMode = raw.promptMode ?? baseEntry?.promptMode ?? "arg";
    if (!["arg", "stdin"].includes(promptMode)) {
      throw relayFailure("AGENTS_CONFIG_INVALID", `stdio-cli agent "${agentId}".promptMode must be "arg" or "stdin"`);
    }
    const timeoutMs = raw.timeoutMs ?? baseEntry?.timeoutMs ?? 180000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000) {
      throw relayFailure("AGENTS_CONFIG_INVALID", `stdio-cli agent "${agentId}".timeoutMs must be between 100 and 600000`);
    }
    return { ...base, args: list("args", []), promptMode, versionArgs: list("versionArgs", ["--version"]), timeoutMs, envAllowlist: list("envAllowlist", []), capabilities };
  }

  if (executable !== null && (typeof executable !== "string" || !path.isAbsolute(executable) || executable.includes("\0"))) {
    throw relayFailure("AGENTS_CONFIG_INVALID", `Agent "${agentId}".executable must be null or an absolute path`);
  }

  if (adapterType === "builtin-cli") {
    const builtinProvider = raw.builtinProvider ?? baseEntry?.builtinProvider ?? agentId;
    if (!BUILTIN_CLI_PROVIDERS.includes(builtinProvider)) {
      throw relayFailure("AGENTS_CONFIG_INVALID", `builtin-cli agent "${agentId}" requires builtinProvider in ${BUILTIN_CLI_PROVIDERS.join(", ")}`);
    }
    return { ...base, builtinProvider, capabilities };
  }
  return { ...base, capabilities };
}

export function readAgentsConfigFile(filePath, { requirePrivate = true } = {}) {
  if (!path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw relayFailure("AGENTS_CONFIG_INVALID", "Agents configuration path must be absolute");
  }
  try {
    fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (requirePrivate) assertPrivateRelayFile(filePath, { missing: false });
  const raw = readRegularConfigFile(filePath, { missing: false, maxBytes: 256 * 1024, label: "Local agents configuration" });
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw relayFailure("AGENTS_CONFIG_INVALID", "Local agents configuration is not valid JSON");
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !isPlainObject(parsed.agents)) {
    throw relayFailure("AGENTS_CONFIG_INVALID", "Local agents configuration must have schemaVersion: 1 and an agents object");
  }
  if (parsed.includeBuiltins !== undefined && typeof parsed.includeBuiltins !== "boolean") {
    throw relayFailure("AGENTS_CONFIG_INVALID", "includeBuiltins must be a boolean");
  }
  assertNoCredentialKeys(parsed, "agentsConfig");
  const entries = Object.entries(parsed.agents);
  if (entries.length > MAX_AGENTS) {
    throw relayFailure("AGENTS_CONFIG_INVALID", `Local agents configuration exceeds maximum ${MAX_AGENTS} agents`);
  }
  const builtins = defaultAgentsConfig();
  const normalized = {};
  for (const [agentId, entry] of entries) {
    normalized[agentId] = normalizeAgentEntry(agentId, entry, builtins[agentId] ?? null);
  }
  return {
    schemaVersion: 1,
    includeBuiltins: parsed.includeBuiltins ?? true,
    agents: normalized,
  };
}

function statKeyFor(filePath) {
  if (!filePath) return "none";
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    return `error:${error.code ?? "unknown"}`;
  }
}

const noChange = () => ({ changed: false, added: [], removed: [], disabled: [], enabled: [], updated: [] });

export class LocalAgentRegistry {
  constructor({ configPath = null, env = process.env, adapterFactories = {}, requirePrivate = true, now = () => new Date().toISOString() } = {}) {
    this.configPath = configPath;
    this.env = env;
    this.adapterFactories = adapterFactories;
    this.requirePrivate = requirePrivate;
    this.now = now;
    this.entries = new Map();
    this.adapters = new Map();
    this.degraded = new Map();
    this.lastStatKey = null;
    this.lastReloadError = null;
    this.onActivity = null; // set by the dispatcher; adapters call ctx.notify() when a target reports progress
    this.unreported = noChange();
  }

  #disposeAdapter(agentId) {
    const adapter = this.adapters.get(agentId);
    this.adapters.delete(agentId);
    if (adapter && typeof adapter.dispose === "function") {
      Promise.resolve(adapter.dispose()).catch(() => {});
    }
  }

  #set(agentId, descriptor, status) {
    this.#disposeAdapter(agentId);
    const factory = status === "disabled" ? null : this.adapterFactories[descriptor.adapterType];
    const adapter = typeof factory === "function" ? factory(descriptor, { env: this.env, notify: () => this.onActivity?.() }) : null;
    if (adapter) this.adapters.set(agentId, adapter);
    this.entries.set(agentId, { ...descriptor, descriptor, status, updatedAt: this.now() });
  }

  #desiredDescriptors() {
    const builtins = defaultAgentsConfig();
    if (!this.configPath) return builtins;
    const loaded = readAgentsConfigFile(this.configPath, { requirePrivate: this.requirePrivate });
    if (!loaded) return builtins;
    return loaded.includeBuiltins ? { ...builtins, ...loaded.agents } : loaded.agents;
  }

  load() {
    return this.reload();
  }

  // Explicit reloads report everything that changed since the previous explicit reload, including
  // changes the dispatcher already picked up (and applied) in the background via reloadIfChanged().
  reload() {
    const diff = this.#reload();
    const merged = noChange();
    for (const key of Object.keys(merged)) {
      if (Array.isArray(merged[key])) merged[key] = [...new Set([...this.unreported[key], ...diff[key]])];
    }
    merged.changed = this.unreported.changed || diff.changed;
    this.unreported = noChange();
    return merged;
  }

  #reload() {
    this.lastStatKey = statKeyFor(this.configPath);
    const desired = this.#desiredDescriptors();
    this.lastReloadError = null;
    const diff = noChange();

    for (const [agentId, existing] of this.entries) {
      if (Object.hasOwn(desired, agentId) || existing.status === "deregistered") continue;
      this.#disposeAdapter(agentId);
      this.degraded.delete(agentId);
      this.entries.set(agentId, { ...existing, enabled: false, status: "deregistered", updatedAt: this.now() });
      diff.removed.push(agentId);
    }

    for (const [agentId, descriptor] of Object.entries(desired)) {
      const prev = this.entries.get(agentId);
      if (!descriptor.enabled) {
        if (prev?.status === "disabled") continue;
        this.degraded.delete(agentId);
        this.#set(agentId, descriptor, "disabled");
        diff.disabled.push(agentId);
      } else if (!prev || prev.status === "deregistered" || prev.status === "disabled") {
        this.degraded.delete(agentId);
        this.#set(agentId, descriptor, "active");
        (prev ? diff.enabled : diff.added).push(agentId);
      } else if (JSON.stringify(prev.descriptor) !== JSON.stringify(descriptor)) {
        this.#set(agentId, descriptor, this.degraded.has(agentId) ? "degraded" : "active");
        diff.updated.push(agentId);
      }
    }
    diff.changed = Object.values(diff).some(list => Array.isArray(list) && list.length > 0);
    return diff;
  }

  reloadIfChanged() {
    if (!this.configPath) return noChange();
    const nextKey = statKeyFor(this.configPath);
    if (nextKey === this.lastStatKey) return noChange();
    try {
      const diff = this.#reload();
      for (const key of Object.keys(diff)) if (Array.isArray(diff[key])) this.unreported[key].push(...diff[key]);
      this.unreported.changed ||= diff.changed;
      return diff;
    } catch (error) {
      this.lastStatKey = nextKey;
      this.lastReloadError = { code: error.code ?? "AGENTS_CONFIG_INVALID", reason: error.message, at: this.now() };
      return { ...noChange(), error: this.lastReloadError };
    }
  }

  get(agentId) {
    const entry = this.entries.get(agentId);
    if (!entry) return null;
    const degraded = this.degraded.get(agentId) ?? null;
    return {
      ...entry,
      status: entry.status === "active" && degraded ? "degraded" : entry.status,
      degraded,
      adapter: this.adapters.get(agentId) ?? null,
    };
  }

  list() {
    return [...this.entries.keys()].sort().map(agentId => {
      const entry = this.get(agentId);
      const { adapter: _adapter, descriptor: _descriptor, ...publicInfo } = entry;
      return publicInfo;
    });
  }

  markDegraded(agentId, code, reason) {
    const entry = this.entries.get(agentId);
    if (!entry || entry.status === "deregistered" || entry.status === "disabled") return false;
    const info = { code, reason, at: this.now() };
    this.degraded.set(agentId, info);
    this.entries.set(agentId, { ...entry, status: "degraded", updatedAt: this.now() });
    return true;
  }

  clearDegraded(agentId) {
    const entry = this.entries.get(agentId);
    const had = this.degraded.delete(agentId);
    if (entry && entry.status === "degraded") {
      this.entries.set(agentId, { ...entry, status: "active", updatedAt: this.now() });
      return true;
    }
    return had;
  }

  canAcceptQueue(agentId) {
    const entry = this.get(agentId);
    if (!entry) {
      return { ok: false, code: "AGENT_NOT_REGISTERED", reason: `Agent "${agentId}" is not registered in local agents configuration` };
    }
    if (entry.status === "deregistered") {
      return { ok: false, code: "AGENT_DEREGISTERED", reason: `Agent "${agentId}" was removed from agents configuration; existing receipts remain readable` };
    }
    if (entry.status === "disabled") {
      return { ok: false, code: "AGENT_DISABLED", reason: `Agent "${agentId}" is disabled in agents configuration` };
    }
    if (entry.status === "degraded") {
      return { ok: false, code: entry.degraded?.code ?? "AGENT_DEGRADED", reason: entry.degraded?.reason ?? `Agent "${agentId}" is degraded` };
    }
    return { ok: true, descriptor: entry };
  }

  async dispose() {
    const closers = [];
    for (const [agentId, adapter] of this.adapters.entries()) {
      this.adapters.delete(agentId);
      if (adapter && typeof adapter.dispose === "function") {
        closers.push(Promise.resolve(adapter.dispose()).catch(() => {}));
      }
    }
    await Promise.all(closers);
  }
}
