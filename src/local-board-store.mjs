import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { RELAY_UUID, prepareRelayJson, privateRelayDirectory, relayFailure, writeRelayJson } from "./background-relay-config.mjs";
import { assertPrivateRelayFile } from "./background-relay-storage.mjs";
import { isValidAgentId } from "./local-agent-registry.mjs";
import { readRegularConfigFile } from "./project-policy.mjs";

export const BOARD_STATUSES = Object.freeze(["queued", "dispatching", "accepted", "completed", "failed", "unknown", "refused", "paused", "expired", "cancelled"]);
export const BOARD_TERMINAL_STATUSES = new Set(["completed", "failed", "unknown", "refused", "expired", "cancelled"]);
export const SESSION_STATES = Object.freeze(["working", "waiting", "stopped", "paused"]);
export const PERMISSION_PAUSE = "PERMISSION_OR_CONFIRMATION_REQUIRED";
export const ORPHANED_PAUSE = "ORPHANED_REPLY_TARGET";
const ACTIVE_IN_QUEUE = new Set(["queued", "paused", "dispatching"]);
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_HOPS = 4;
const MAX_GROUP_TASKS = 32;
const fail = (code, message, deliveryState = "not_sent") => relayFailure(code, message, deliveryState);
// Only an unresolved unknown whose delivery is itself uncertain holds the session: resending could duplicate work.
// A known delivery with a lost result (relay restart, observation timeout) has nothing to replay.
const blocksSession = entry => entry.status === "unknown" && entry.deliveryState !== "sent" && !entry.resolution;
const sha256Hex = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function truncateText(text) {
  if (text === null || text === undefined) return { text: null, truncated: false };
  const raw = String(text);
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= MAX_TEXT_BYTES) return { text: raw, truncated: false };
  let end = MAX_TEXT_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function sessionKeyFor(target) {
  return `${target?.locality ?? "local"}:${target?.hostId ?? "local"}:${target?.agentId ?? "unknown"}:${target?.sessionId ? String(target.sessionId) : "stateless"}`;
}

export function deterministicCallbackId(sourceRequestId, tag) {
  const hex = sha256Hex(["local-board-callback-v1", sourceRequestId, tag]).slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

function normalizeEndpoint(endpoint, label) {
  if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) throw fail("BOARD_REQUEST_INVALID", `${label} must be an object`);
  if ((endpoint.locality ?? "local") !== "local" || (endpoint.hostId ?? "local") !== "local") {
    throw fail("REMOTE_TRANSPORT_UNSUPPORTED", `Only local ${label} addresses are supported in this release`);
  }
  if (!isValidAgentId(endpoint.agentId)) throw fail("BOARD_REQUEST_INVALID", `${label}.agentId is invalid`);
  if (typeof endpoint.cwd !== "string" || !path.isAbsolute(endpoint.cwd) || endpoint.cwd.includes("\0")) {
    throw fail("BOARD_REQUEST_INVALID", `${label}.cwd must be an absolute path`);
  }
  const normalized = { locality: "local", hostId: "local", agentId: endpoint.agentId, cwd: endpoint.cwd };
  for (const key of ["sessionId", "taskId"]) {
    const value = endpoint[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw fail("BOARD_REQUEST_INVALID", `${label}.${key} must be a non-empty string`);
    normalized[key] = value.trim();
  }
  return normalized;
}

const PERMISSION_TEXT = "Action required: Target session has NOT finished the task and is waiting for human permission, authorization, or confirmation. Tell the user immediately and dispatch the user's decision via send_board_task after confirmation.";
const CODE_WARNINGS = {
  CODEX_TURN_NOT_STARTED: "Warning: Target session returned to idle without starting a new turn. The delegated task did NOT start; do NOT treat this as completed.",
  CODEX_TURN_INTERRUPTED: "Warning: Target turn was interrupted before completion. Inspect any partial output below and inform the user.",
  BOARD_TTL_EXPIRED: "Warning: The task expired on the local board before the target became ready; it was NOT delivered.",
  CLAUDE_RECEIPT_LOST: "Warning: The task WAS delivered, but its result could not be collected (the relay restarted). Read the target session directly; do NOT resend.",
  BOARD_OBSERVATION_EXPIRED: "Warning: The task WAS delivered, but no completion was observed before the board TTL. Read the target session directly; do NOT resend.",
};
const UNKNOWN_TEXT = "Warning: Delivery outcome is unknown (inspect with read_board_delivery before assuming execution).";
const TARGET_STOPPED_TEXT = "Warning: Target session is currently closed/stopped or missing. The task remains queued until the target session is reopened or cancelled with cancel_board_task.";

function formatCallbackPrompt(source, { status, output, diagnostic, noticeKind, orphaned }) {
  const kind = noticeKind ?? status;
  const group = source.taskGroupId;
  const humanGate = noticeKind === "needs_attention" || noticeKind === "permission_required";
  const actionRequired = status === "paused" || humanGate;
  const code = diagnostic?.code ?? "";
  const header = actionRequired ? `[ACTION REQUIRED · agent-bridge (${kind}) · group ${group}]`
    : noticeKind ? `[Notice from agent-bridge (${noticeKind}) · group ${group}]`
      : `[Callback from agent-bridge (${status}) · group ${group}]`;
  const lines = [
    header,
    `Source agent: ${source.target.agentId}${source.target.sessionId ? ` (${source.target.sessionId})` : ""}`,
    `Source requestId: ${source.requestId} (seq #${source.seq})`,
    `Status: ${status}`,
  ];
  if (orphaned) lines.push("Note: original reply target was deregistered; preserved on local board under taskGroupId.");
  const warning = actionRequired
    ? (humanGate ? PERMISSION_TEXT : `Action required: Target agent is unavailable (${code || kind}). The task has NOT run; it stays paused on the local board and resumes when the agent recovers (reload_local_agents with resumeAgentId resumes a degraded agent). Tell the user.`)
    : noticeKind === "target_stopped" ? TARGET_STOPPED_TEXT
      : CODE_WARNINGS[code] ?? (code === "CLAUDE_DELIVERY_UNKNOWN" || status === "unknown" ? UNKNOWN_TEXT : null);
  if (warning) lines.push(warning);
  if (diagnostic?.code || diagnostic?.reason) lines.push(`Diagnostic: [${diagnostic.code ?? "ERROR"}] ${diagnostic.reason ?? ""}`.trim());
  if (typeof output === "string" && output.trim()) {
    const chars = [...output];
    lines.push("", "Result:", chars.length > 8000 ? `${chars.slice(0, 5500).join("")}\n[truncated; use read_board_delivery for full output]\n${chars.slice(-2500).join("")}` : output);
  }
  return lines.join("\n");
}

export class LocalBoardStore {
  constructor({
    root,
    now = () => new Date().toISOString(),
    nowMs = () => Date.now(),
    maxEntries = 2048,
    maxActivePerSession = 32,
    defaultTtlMs = 7 * 24 * 60 * 60 * 1000,
    dispatchLeaseMs = 45000,
  } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) throw fail("BOARD_CONFIG_INVALID", "LocalBoardStore root must be an absolute path");
    this.root = path.resolve(root);
    this.entriesDir = path.join(this.root, "entries");
    this.stateFile = path.join(this.root, "state.json");
    Object.assign(this, { now, nowMs, maxEntries, maxActivePerSession, defaultTtlMs, dispatchLeaseMs });
    this.nextSeq = 1;
    this.entries = new Map();
    this.requestIndex = new Map();
    this.sessions = new Map();
    this.groups = new Map();
    this.progress = new Map();
    this.quarantined = [];
    this.skippedFutureEntries = [];
  }

  #write(entry, durable = true) {
    writeRelayJson(path.join(this.entriesDir, `${entry.seq}.json`), entry, { durable });
    this.onTransition?.();
  }

  // Cursors and open groups can be rebuilt from entries. Explicit group closures need a durable write.
  #state() {
    const sessions = Object.fromEntries([...this.sessions].sort(([a], [b]) => a.localeCompare(b)));
    return { schemaVersion: 1, nextSeq: this.nextSeq, sessions, groups: Object.fromEntries(this.groups), updatedAt: this.now() };
  }

  #saveState(durable = false) {
    writeRelayJson(this.stateFile, this.#state(), { durable });
  }

  #session(sessionKey, target) {
    return this.sessions.get(sessionKey) ?? { sessionKey, agentId: target.agentId, sessionId: target.sessionId ?? null, cwd: target.cwd,
      sessionState: "waiting", pauseCode: null, lastEnqueuedSeq: 0, lastDeliveredSeq: 0, lastAckedSeq: 0, blockedByUnknownSeq: null, updatedAt: this.now() };
  }

  #entry(seq, allowed = null, deliveryState = "not_sent") {
    const entry = this.entries.get(seq);
    if (!entry) throw fail("BOARD_ENTRY_NOT_FOUND", `Entry #${seq} not found`);
    if (allowed && !allowed.includes(entry.status)) {
      throw fail("BOARD_STATE_CONFLICT", `Entry #${seq} is "${entry.status}", expected ${allowed.join(" or ")}`, deliveryState);
    }
    return entry;
  }

  #byRequest(requestId) {
    const seq = this.requestIndex.get(requestId);
    if (seq === undefined) throw fail("BOARD_ENTRY_NOT_FOUND", "Board entry not found for requestId");
    return this.entries.get(seq);
  }

  #refreshBlocked(session) {
    let blocked = null;
    for (const entry of this.entries.values()) {
      if (entry.sessionKey === session.sessionKey && blocksSession(entry)) { blocked = entry.seq; break; }
    }
    session.blockedByUnknownSeq = blocked;
  }

  initialize() {
    privateRelayDirectory(this.root);
    privateRelayDirectory(this.entriesDir);
    this.entries.clear();
    this.requestIndex.clear();
    this.sessions.clear();
    this.groups.clear();
    this.progress.clear();
    this.quarantined = [];
    this.skippedFutureEntries = [];
    this.nextSeq = 1;

    if (assertPrivateRelayFile(this.stateFile, { missing: true })) {
      const raw = readRegularConfigFile(this.stateFile, { missing: false, maxBytes: MAX_FILE_BYTES, label: "Local board state" });
      let state;
      try { state = JSON.parse(raw); } catch { state = undefined; }
      if (state === undefined) {
        // Rebuild recoverable metadata from receipts and keep the corrupt state for inspection.
        fs.renameSync(this.stateFile, `${this.stateFile}.corrupt`);
        this.quarantined.push("state.json");
      } else {
        if (!state || state.schemaVersion !== 1 || !Number.isSafeInteger(state.nextSeq) || state.nextSeq < 1) {
          throw fail("BOARD_STATE_INVALID", "Local board state has unsupported schema");
        }
        this.nextSeq = state.nextSeq;
        for (const [id, group] of Object.entries(state.groups ?? {})) {
          if (RELAY_UUID.test(id) && group?.taskGroupId === id && ["open", "done"].includes(group.status)) this.groups.set(id, group);
        }
        for (const [key, { state: _legacyTypo, ...session }] of Object.entries(state.sessions ?? {})) this.sessions.set(key, session);
      }
    }

    const savedNextSeq = this.nextSeq;
    const files = fs.readdirSync(this.entriesDir).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const name of files) {
      const file = path.join(this.entriesDir, name);
      assertPrivateRelayFile(file, { missing: false });
      let entry = null;
      try { entry = JSON.parse(readRegularConfigFile(file, { missing: false, maxBytes: MAX_FILE_BYTES, label: "Local board entry" })); } catch {}
      if (entry && typeof entry === "object" && Number.isSafeInteger(entry.schemaVersion) && entry.schemaVersion > 1) {
        this.skippedFutureEntries.push(name);
        this.nextSeq = Math.max(this.nextSeq, parseInt(name, 10) + 1);
        continue;
      }
      if (!entry || entry.schemaVersion !== 1 || !Number.isSafeInteger(entry.seq) || `${entry.seq}.json` !== name || typeof entry.sessionKey !== "string"
          || !entry.target || !RELAY_UUID.test(entry.requestId ?? "") || !BOARD_STATUSES.includes(entry.status) || this.requestIndex.has(entry.requestId)) {
        // Keep the bytes for inspection but do not let one bad file stop the whole relay.
        fs.renameSync(file, `${file}.corrupt`);
        this.quarantined.push(name);
        this.nextSeq = Math.max(this.nextSeq, parseInt(name, 10) + 1);
        continue;
      }
      this.nextSeq = Math.max(this.nextSeq, entry.seq + 1);
      const session = this.#session(entry.sessionKey, entry.target);
      this.sessions.set(entry.sessionKey, session);
      if (entry.status === "dispatching") {
        Object.assign(entry, { status: "unknown", deliveryState: "unknown", leaseExpiresAt: null, updatedAt: this.now(),
          diagnostic: { code: "BOARD_DISPATCH_INTERRUPTED", reason: "Daemon restarted while dispatch was in flight; inspect destination before resending", deliveryState: "unknown" } });
        this.#write(entry);
      }
      if (entry.status === "accepted") entry.observeUntil ??= new Date((Date.parse(entry.updatedAt) || this.nowMs()) + this.defaultTtlMs).toISOString();
      session.lastEnqueuedSeq = Math.max(session.lastEnqueuedSeq ?? 0, entry.seq);
      if (entry.status === "accepted" || entry.deliveryState === "sent") session.lastDeliveredSeq = Math.max(session.lastDeliveredSeq ?? 0, entry.seq);
      if (entry.status === "completed") session.lastAckedSeq = Math.max(session.lastAckedSeq ?? 0, entry.seq);
      if (entry.kind === "task" && (!this.groups.has(entry.taskGroupId) || entry.seq >= savedNextSeq)) {
        this.groups.set(entry.taskGroupId, this.#openGroup(entry));
      }
      this.entries.set(entry.seq, entry);
      this.requestIndex.set(entry.requestId, entry.seq);
    }
    for (const session of this.sessions.values()) this.#refreshBlocked(session);
    this.#pruneGroups();
    this.#saveState();
  }

  // Drop the oldest finished entries whose callbacks are no longer needed.
  #prune() {
    const goal = Math.floor(this.maxEntries * 0.9);
    const pending = new Set([...this.pendingNotifications()].map(item => item.entry.seq));
    for (const entry of [...this.entries.values()]) {
      if (this.entries.size <= goal) break;
      if (!BOARD_TERMINAL_STATUSES.has(entry.status) || blocksSession(entry) || pending.has(entry.seq)) continue;
      try { fs.unlinkSync(path.join(this.entriesDir, `${entry.seq}.json`)); } catch (error) { if (error.code !== "ENOENT") throw error; }
      this.entries.delete(entry.seq);
      this.progress.delete(entry.seq);
      this.requestIndex.delete(entry.requestId);
    }
    this.#pruneGroups();
    this.#saveState();
  }

  #pruneGroups() {
    const referencedGroups = new Set([...this.entries.values()].map(entry => entry.taskGroupId));
    const detached = [];
    for (const [id, group] of this.groups) {
      if (referencedGroups.has(id)) continue;
      if (group.status === "done") this.groups.delete(id);
      else detached.push(group);
    }
    // Keep at most one pruning batch of recent open goals after their last receipt ages out.
    detached.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    const keep = Math.ceil(this.maxEntries / 10);
    for (const group of detached.slice(0, -keep)) this.groups.delete(group.taskGroupId);
  }

  enqueue({
    requestId, kind = "task", taskGroupId = null, rootOrigin = null, replyTo = null, notifyOnFinish = true, hopCount = 0, inReplyToSeq = null,
    target, mode = "queue", prompt, ttlMs = this.defaultTtlMs, pauseCode = null, pauseReason = null,
  }) {
    if (!RELAY_UUID.test(requestId ?? "")) throw fail("BOARD_REQUEST_INVALID", "requestId must be a valid UUID");
    if (!["task", "callback", "notice"].includes(kind)) throw fail("BOARD_REQUEST_INVALID", "kind must be task, callback, or notice");
    if (!Number.isSafeInteger(hopCount) || hopCount < 0) throw fail("BOARD_REQUEST_INVALID", "hopCount must be a non-negative integer");
    if (mode !== "queue") throw fail("DELIVERY_MODE_UNSUPPORTED", `Delivery mode "${mode}" is not supported in Phase 1; use "queue"`);
    if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0") || Buffer.byteLength(prompt, "utf8") > MAX_TEXT_BYTES) {
      throw fail("BOARD_REQUEST_INVALID", "prompt must be non-empty UTF-8 within 256 KiB without NUL");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw fail("BOARD_REQUEST_INVALID", "ttlMs must be a positive number");
    const normalizedTarget = normalizeEndpoint(target, "target");
    const normalizedReplyTo = replyTo ? normalizeEndpoint(replyTo, "replyTo") : null;
    const normalizedRoot = rootOrigin ? normalizeEndpoint(rootOrigin, "rootOrigin") : normalizedReplyTo;
    const group = taskGroupId ?? requestId;
    if (!RELAY_UUID.test(group)) throw fail("BOARD_REQUEST_INVALID", "taskGroupId must be a valid UUID");

    const digest = sha256Hex({ kind, target: normalizedTarget, prompt, mode, replyTo: normalizedReplyTo, taskGroupId: group });
    const existingSeq = this.requestIndex.get(requestId);
    if (existingSeq !== undefined) {
      const existing = this.entries.get(existingSeq);
      if (existing.digest !== digest) throw fail("BOARD_REQUEST_CONFLICT", "requestId already belongs to a different board entry");
      return { entry: structuredClone(existing), duplicate: true };
    }
    let effectiveHopCount = hopCount;
    if (kind === "task" && taskGroupId) {
      let count = 0;
      for (const item of this.entries.values()) {
        if (item.kind !== "task" || item.taskGroupId !== group) continue;
        count++;
        if (normalizedReplyTo && item.target.agentId === normalizedReplyTo.agentId && item.target.cwd === normalizedReplyTo.cwd
            && (item.target.sessionId ?? null) === (normalizedReplyTo.sessionId ?? null)) {
          effectiveHopCount = Math.max(effectiveHopCount, (item.hopCount ?? 0) + 1);
        }
      }
      if (count >= MAX_GROUP_TASKS) throw fail("BOARD_GROUP_TASK_LIMIT_EXCEEDED", "Task group reached its 32-task limit");
    }
    if (kind === "task" && effectiveHopCount > MAX_HOPS) throw fail("BOARD_HOP_LIMIT_EXCEEDED", "Delegation hop limit exceeded");
    if (this.entries.size >= this.maxEntries) this.#prune();
    if (this.entries.size >= this.maxEntries) throw fail("BOARD_STORAGE_LIMIT", "Local board has reached maxEntries limit");
    const sessionKey = sessionKeyFor(normalizedTarget);
    let active = 0;
    for (const item of this.entries.values()) if (item.sessionKey === sessionKey && ACTIVE_IN_QUEUE.has(item.status)) active++;
    if (active >= this.maxActivePerSession) throw fail("BOARD_SESSION_QUEUE_FULL", `Queue for ${sessionKey} is full`);

    const seq = this.nextSeq;
    const createdAt = this.now();
    const entry = {
      schemaVersion: 1, seq, requestId, kind, taskGroupId: group, rootOrigin: normalizedRoot, replyTo: normalizedReplyTo,
      notifyOnFinish: Boolean(notifyOnFinish && normalizedReplyTo), hopCount: effectiveHopCount, inReplyToSeq, sessionKey, target: normalizedTarget, mode, prompt, digest,
      status: pauseCode ? "paused" : "queued", deliveryState: "not_sent", attempts: 0, pauseCode: pauseCode ?? null, pauseReason: pauseReason ?? null,
      leaseExpiresAt: null, ttlAt: new Date(this.nowMs() + ttlMs).toISOString(), adapterReceipt: null, output: null, outputTruncated: false,
      diagnostic: null, callbackDispatched: false, noticesSent: [], resolution: null, createdAt, updatedAt: createdAt,
    };
    // Capacity errors must precede the durable receipt, which is sufficient for dispatch on restart.
    const state = this.#state();
    state.nextSeq = seq + 1;
    const session = this.#session(sessionKey, normalizedTarget);
    state.sessions[sessionKey] = { ...session, lastEnqueuedSeq: Math.max(session.lastEnqueuedSeq, seq), updatedAt: createdAt };
    if (kind === "task") state.groups[group] = this.#openGroup(entry);
    const saveState = prepareRelayJson(this.stateFile, state, { durable: false });
    this.#write(entry);
    this.nextSeq = state.nextSeq;
    this.entries.set(seq, entry);
    if (kind === "task") this.groups.set(group, state.groups[group]);
    this.requestIndex.set(requestId, seq);
    this.sessions.set(sessionKey, state.sessions[sessionKey]);
    saveState();
    return { entry: structuredClone(entry), duplicate: false };
  }

  #openGroup(entry) {
    const previous = this.groups.get(entry.taskGroupId);
    return { taskGroupId: entry.taskGroupId, goal: previous?.goal ?? entry.prompt.trim().replace(/\s+/g, " ").slice(0, 160),
      status: "open", closedAt: null, closeNote: null, updatedAt: entry.createdAt };
  }

  listGroups() {
    return [...this.groups.values()].map(group => ({ ...group }));
  }

  closeGroup(taskGroupId, { note = "" } = {}) {
    const group = this.groups.get(taskGroupId);
    if (!group) throw fail("BOARD_GROUP_NOT_FOUND", "No board group exists for this taskGroupId");
    if (typeof note !== "string" || note.length > 1024) throw fail("BOARD_REQUEST_INVALID", "Group close note must fit in 1024 characters");
    if (group.status !== "done") {
      const at = this.now();
      const closed = { ...group, status: "done", closedAt: at, closeNote: note, updatedAt: at };
      this.groups.set(taskGroupId, closed);
      try { this.#saveState(true); } catch (error) { this.groups.set(taskGroupId, group); throw error; }
      this.onTransition?.();
    }
    return { ...this.groups.get(taskGroupId) };
  }

  updateProgress(seq, progress) {
    if (this.entries.get(seq)?.status !== "accepted" || !progress || typeof progress !== "object") return;
    const fields = {};
    for (const key of ["phase", "summary", "conversationStatus", "lastStepType", "lastStepIndex"]) {
      const value = progress[key];
      if (typeof value === "string") fields[key] = value.slice(0, 200);
      else if (Number.isSafeInteger(value)) fields[key] = value;
    }
    const previous = this.progress.get(seq);
    const timestamp = new Date(progress.lastActivityAt ?? NaN);
    const same = previous && Object.keys(fields).every(key => fields[key] === previous[key]);
    let lastActivityAt = same ? previous.lastActivityAt : this.now();
    if (Number.isFinite(timestamp.getTime())) lastActivityAt = timestamp.toISOString();
    this.progress.set(seq, { ...fields, lastActivityAt });
  }

  getBySeq(seq) {
    const entry = this.entries.get(seq);
    return entry ? structuredClone(entry) : null;
  }

  getByRequestId(requestId) {
    const seq = this.requestIndex.get(requestId);
    return seq === undefined ? null : this.getBySeq(seq);
  }

  listEntries({ taskGroupId, sessionKey, agentId, status, limit = 50, sinceSeq = 0, compact = false } = {}) {
    const max = Number.isSafeInteger(limit) && limit > 0 ? limit : 50;
    const items = [];
    for (const entry of this.entries.values()) {
      if (entry.seq <= sinceSeq || (taskGroupId && entry.taskGroupId !== taskGroupId) || (sessionKey && entry.sessionKey !== sessionKey)
          || (agentId && entry.target.agentId !== agentId) || (status && entry.status !== status)) continue;
      items.push(entry);
    }
    return items.slice(-max).map(entry => {
      if (!compact) return structuredClone(entry);
      const { seq, requestId, taskGroupId, kind, sessionKey, status, deliveryState, updatedAt, inReplyToSeq } = entry;
      return { seq, requestId, taskGroupId, kind, sessionKey, status, deliveryState, updatedAt, inReplyToSeq,
        agentId: entry.target.agentId, diagnosticCode: entry.diagnostic?.code ?? entry.pauseCode };
    });
  }

  listSessions() {
    const counts = new Map();
    for (const entry of this.entries.values()) {
      if (!["queued", "paused", "dispatching", "accepted", "unknown"].includes(entry.status)) continue;
      const bucket = counts.get(entry.sessionKey) ?? {};
      bucket[entry.status] = (bucket[entry.status] ?? 0) + 1;
      counts.set(entry.sessionKey, bucket);
    }
    return [...this.sessions.values()].sort((a, b) => a.sessionKey.localeCompare(b.sessionKey)).map(session => {
      const c = counts.get(session.sessionKey) ?? {};
      return { ...structuredClone(session), queuedCount: c.queued ?? 0, pausedCount: c.paused ?? 0, dispatchingCount: c.dispatching ?? 0, acceptedCount: c.accepted ?? 0, unknownCount: c.unknown ?? 0 };
    });
  }

  queuedSessionKeys() {
    const keys = new Set();
    for (const entry of this.entries.values()) if (entry.status === "queued") keys.add(entry.sessionKey);
    return [...keys].sort();
  }

  nextDrainable(sessionKey) {
    if (this.sessions.get(sessionKey)?.blockedByUnknownSeq != null) return null;
    for (const entry of this.entries.values()) {
      if (entry.sessionKey === sessionKey && entry.status === "queued") return structuredClone(entry);
    }
    return null;
  }

  hasActiveWork() {
    for (const entry of this.entries.values()) if (entry.status === "queued" || entry.status === "dispatching" || entry.status === "accepted") return true;
    return false;
  }

  // Probe results are transient: kept in memory only and never worth a disk write.
  setSessionState(sessionKey, sessionState, pauseCode = null) {
    if (!SESSION_STATES.includes(sessionState)) throw new Error(`Invalid sessionState: ${sessionState}`);
    const session = this.sessions.get(sessionKey);
    if (!session) return null;
    if (session.sessionState !== sessionState || session.pauseCode !== pauseCode) {
      Object.assign(session, { sessionState, pauseCode, updatedAt: this.now() });
      this.onTransition?.();
    }
    return structuredClone(session);
  }

  beginDispatch(seq, leaseMs = this.dispatchLeaseMs) {
    const entry = this.#entry(seq, ["queued"]);
    const blocked = this.sessions.get(entry.sessionKey)?.blockedByUnknownSeq;
    if (blocked != null) throw fail("SESSION_HEAD_UNKNOWN", `Session ${entry.sessionKey} is blocked by unresolved unknown seq #${blocked}`);
    Object.assign(entry, { status: "dispatching", deliveryState: "unknown", attempts: entry.attempts + 1,
      leaseExpiresAt: new Date(this.nowMs() + leaseMs).toISOString(), updatedAt: this.now() });
    this.#write(entry);
    return structuredClone(entry);
  }

  requeueUnsent(seq, reason = null) {
    const entry = this.#entry(seq, ["dispatching"]);
    Object.assign(entry, { status: "queued", deliveryState: "not_sent", leaseExpiresAt: null, updatedAt: this.now() });
    if (reason) entry.pauseReason = reason;
    this.#write(entry);
    return structuredClone(entry);
  }

  markAccepted(seq, adapterReceipt = null) {
    const entry = this.#entry(seq, ["dispatching"], "unknown");
    Object.assign(entry, { status: "accepted", deliveryState: "sent", leaseExpiresAt: null, adapterReceipt, updatedAt: this.now(),
      acceptedAtMs: this.nowMs(), observeUntil: new Date(this.nowMs() + this.defaultTtlMs).toISOString() });
    const session = this.sessions.get(entry.sessionKey);
    if (session) Object.assign(session, { lastDeliveredSeq: Math.max(session.lastDeliveredSeq, seq), updatedAt: entry.updatedAt });
    this.#write(entry);
    this.#saveState();
    return structuredClone(entry);
  }

  #finish(entry, fields, output) {
    const { text, truncated } = truncateText(output);
    Object.assign(entry, fields, { leaseExpiresAt: null, output: text, outputTruncated: truncated, updatedAt: this.now() });
  }

  markTerminal(seq, { status, deliveryState, output = null, diagnostic = null }) {
    const entry = this.#entry(seq);
    if (!BOARD_TERMINAL_STATUSES.has(status)) throw fail("BOARD_STATE_INVALID", `Invalid terminal status "${status}"`);
    // A finished entry never changes again: a late adapter result must not rewrite an outcome that was already reported.
    if (BOARD_TERMINAL_STATUSES.has(entry.status)) throw fail("BOARD_STATE_CONFLICT", `Entry #${seq} is already "${entry.status}"`, entry.deliveryState);
    this.#finish(entry, {
      status, diagnostic: diagnostic ?? null,
      deliveryState: deliveryState ?? (status === "unknown" ? "unknown" : status === "completed" ? "sent" : "not_sent"),
    }, output);
    const session = this.sessions.get(entry.sessionKey);
    if (session) {
      if (status === "completed") {
        session.lastDeliveredSeq = Math.max(session.lastDeliveredSeq, seq);
        session.lastAckedSeq = Math.max(session.lastAckedSeq, seq);
      } else if (blocksSession(entry)) {
        session.blockedByUnknownSeq ??= seq;
      }
      session.updatedAt = entry.updatedAt;
    }
    this.#write(entry);
    this.#saveState();
    return structuredClone(entry);
  }

  markPaused(seq, { pauseCode = PERMISSION_PAUSE, pauseReason = null, output = null, diagnostic = null } = {}) {
    // Only reached after delivery: the target saw the task and stopped to ask a human.
    const entry = this.#entry(seq, ["dispatching", "accepted"]);
    this.#finish(entry, { status: "paused", deliveryState: "sent", pauseCode, pauseReason, diagnostic: diagnostic ?? null }, output);
    const session = this.sessions.get(entry.sessionKey);
    if (session) Object.assign(session, { sessionState: "paused", pauseCode, updatedAt: entry.updatedAt });
    this.#write(entry);
    return structuredClone(entry);
  }

  pauseQueuedForAgent(agentId, pauseCode, pauseReason = null) {
    return this.#retag(entry => entry.target.agentId === agentId && entry.status === "queued", { status: "paused", pauseCode, pauseReason });
  }

  resumePausedForAgent(agentId, pauseCodeFilter = null) {
    return this.#retag(entry => entry.target.agentId === agentId && entry.status === "paused"
      && (!pauseCodeFilter || entry.pauseCode === pauseCodeFilter)
      && entry.pauseCode !== ORPHANED_PAUSE && (entry.pauseCode !== PERMISSION_PAUSE || pauseCodeFilter === PERMISSION_PAUSE),
    { status: "queued", pauseCode: null, pauseReason: null });
  }

  #retag(match, fields) {
    let changed = 0;
    const updatedAt = this.now();
    for (const entry of this.entries.values()) {
      if (!match(entry)) continue;
      Object.assign(entry, fields, { updatedAt });
      this.#write(entry);
      changed++;
    }
    return changed;
  }

  resolveUnknown(requestId, { resolution = "inspected", note = "" } = {}) {
    const entry = this.#byRequest(requestId);
    if (entry.status !== "unknown") throw fail("BOARD_STATE_CONFLICT", `Entry ${requestId} has status "${entry.status}", not "unknown"`);
    const at = this.now();
    Object.assign(entry, { resolution: { resolution, note, at }, updatedAt: at });
    const session = this.sessions.get(entry.sessionKey);
    if (session) { this.#refreshBlocked(session); session.updatedAt = at; }
    this.#write(entry);
    this.#saveState();
    return structuredClone(entry);
  }

  cancel(requestId) {
    const entry = this.#byRequest(requestId);
    if (entry.status !== "queued" && entry.status !== "paused") {
      throw fail("BOARD_CANCEL_NOT_ALLOWED", `Cannot cancel entry in status "${entry.status}"`, entry.deliveryState);
    }
    return this.markTerminal(entry.seq, { status: "cancelled", deliveryState: "not_sent",
      diagnostic: { code: "BOARD_CANCELLED", reason: "Cancelled before dispatch", deliveryState: "not_sent" } });
  }

  // Outbox: every callback/notice an entry still owes its replyTo, derived from durable entry state.
  *pendingNotifications() {
    for (const entry of this.entries.values()) {
      if (!entry.notifyOnFinish || !entry.replyTo) continue;
      let payload;
      // A delivered task paused for a human was already reported as permission_required; its later TTL expiry is noise
      // (the user's answer arrives as a new task).
      if (entry.status === "expired" && entry.deliveryState === "sent" && entry.noticesSent?.includes("permission_required")) continue;
      if (BOARD_TERMINAL_STATUSES.has(entry.status) && entry.status !== "cancelled") {
        payload = { status: entry.status, output: entry.output, diagnostic: entry.diagnostic };
      } else if (entry.status === "paused" && entry.pauseCode && entry.pauseCode !== ORPHANED_PAUSE) {
        // A paused entry that was already delivered stopped to ask a human, whatever code the adapter used;
        // only undelivered pauses mean the agent itself is unavailable.
        const asked = entry.pauseCode === PERMISSION_PAUSE || entry.deliveryState === "sent";
        payload = { status: "paused", noticeKind: asked ? "permission_required" : entry.pauseCode, output: entry.output,
          diagnostic: entry.diagnostic ?? { code: entry.pauseCode, reason: entry.pauseReason } };
      } else continue;
      const tag = payload.noticeKind ?? payload.status;
      // The in-memory flags are a fast path; the deterministic id in requestIndex stays authoritative.
      if (payload.noticeKind ? entry.noticesSent?.includes(tag) : entry.callbackDispatched) continue;
      if (!this.requestIndex.has(deterministicCallbackId(entry.requestId, tag))) yield { entry, payload };
    }
  }

  enqueueCallback(sourceSeqOrEntry, { status, output = null, diagnostic = null, noticeKind = null, orphaned = false } = {}) {
    const source = this.entries.get(typeof sourceSeqOrEntry === "number" ? sourceSeqOrEntry : sourceSeqOrEntry?.seq);
    if (!source?.replyTo) return null;
    const requestId = deterministicCallbackId(source.requestId, noticeKind ?? status);
    if (this.requestIndex.has(requestId)) return noticeKind ? null : this.getByRequestId(requestId);
    const { entry } = this.enqueue({
      requestId, kind: noticeKind ? "notice" : "callback", taskGroupId: source.taskGroupId, rootOrigin: source.rootOrigin, replyTo: null,
      notifyOnFinish: false, hopCount: source.hopCount, inReplyToSeq: source.seq, target: source.replyTo, mode: "queue",
      prompt: formatCallbackPrompt(source, { status, output, diagnostic, noticeKind, orphaned }),
      pauseCode: orphaned ? ORPHANED_PAUSE : null,
      pauseReason: orphaned ? "Original reply target agent was deregistered; result preserved under taskGroupId" : null,
    });
    // Informational flags only; the deterministic callback id in requestIndex is the dedupe authority.
    if (noticeKind) source.noticesSent.push(noticeKind); else source.callbackDispatched = true;
    source.updatedAt = this.now();
    this.#write(source, false);
    return entry;
  }

  sweepExpired(inFlight = new Set()) {
    const currentMs = this.nowMs();
    let expiredCount = 0;
    const timedOutDispatches = [];
    const due = iso => iso && Date.parse(iso) <= currentMs;
    for (const entry of [...this.entries.values()]) {
      if ((entry.status === "queued" || entry.status === "paused") && due(entry.ttlAt)) {
        const sent = entry.deliveryState === "sent";
        this.markTerminal(entry.seq, { status: "expired", deliveryState: sent ? "sent" : "not_sent", diagnostic: sent
          ? { code: "BOARD_PAUSE_EXPIRED", reason: "Target asked for a human decision and none arrived before the board TTL", deliveryState: "sent" }
          : { code: "BOARD_TTL_EXPIRED", reason: "Queued task expired before target became ready", deliveryState: "not_sent" } });
        expiredCount++;
      } else if (entry.status === "dispatching" && !inFlight.has(entry.seq) && due(entry.leaseExpiresAt)) {
        timedOutDispatches.push(this.markTerminal(entry.seq, { status: "unknown", deliveryState: "unknown",
          diagnostic: { code: "BOARD_DISPATCH_LEASE_EXPIRED", reason: "Dispatch lease expired without confirmation; inspect destination before resending", deliveryState: "unknown" } }));
      } else if (entry.status === "accepted" && !inFlight.has(entry.seq) && due(entry.observeUntil)) {
        timedOutDispatches.push(this.markTerminal(entry.seq, { status: "unknown", deliveryState: "sent",
          diagnostic: { code: "BOARD_OBSERVATION_EXPIRED", reason: "Delivered, but no completion was observed before the board TTL; inspect the target session", deliveryState: "sent" } }));
      }
    }
    return { expiredCount, timedOutDispatches };
  }
}
