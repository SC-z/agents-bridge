import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { callAntigravityDesktop } from "./antigravity-ipc.mjs";
import { listAntigravityConversations } from "./antigravity-desktop.mjs";
import { readClaudeDesktopContext, readClaudeDesktopTasks } from "./claude-desktop-context.mjs";
import { readClaudeInboundPolicy } from "./claude-inbound-policy.mjs";
import { captureCodexRolloutWatermark, readCodexNativeTurnResponse } from "./codex-native-response.mjs";
import { NativeDesktopRelay, desktopTaskSocketPath } from "./native-relay.mjs";
import { PeerEndpoint, listClaudeSessions } from "./peer-protocol.mjs";
import { repositoryBinding } from "./project-policy.mjs";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";

const MAX_CAPTURE_BYTES = 256 * 1024;
const SANITIZE_ENV_PATTERN = /^(?:AGENT_RELAY_|CODEX_THREAD_ID$|CODEX_APP_|CODEX_BRIDGE_|CLAUDE_BRIDGE_|CLAUDE_CODE_ENTRYPOINT$|ELECTRON_)/i;
const RUNNING = Object.freeze({ status: "running" });
const notSent = (code, message) => Object.assign(new Error(message), { code, deliveryState: "not_sent" });
const sessionIdRequired = app => ({ state: "paused", pauseCode: "SESSION_ID_REQUIRED", refuse: true, reason: `${app} requires target.sessionId (find it with list_board_sessions)` });

function sameDirectory(left, right) {
  try {
    return path.relative(fs.realpathSync.native(left), fs.realpathSync.native(right)) === "";
  } catch {
    return false;
  }
}

// Discovery may span registered worktrees. Dispatch retains exact checkout matching.
export function directoryMatcher(cwd) {
  const matches = new Map();
  let source;
  return candidate => {
    if (!cwd) return true;
    if (matches.has(candidate)) return matches.get(candidate);
    let match = sameDirectory(cwd, candidate);
    if (!match && typeof candidate === "string" && path.isAbsolute(candidate)) {
      if (source === undefined) source = repositoryBinding(cwd);
      if (source) {
        const other = repositoryBinding(candidate);
        match = other?.common.identity === source.common.identity && other.common.path === source.common.path && other.top.path !== source.top.path;
      }
    }
    matches.set(candidate, match);
    return match;
  };
}

export function classifyRuntimeFailure(error) {
  const text = `${String(error?.code ?? "")} ${error?.message ?? ""} ${error?.stderr ?? ""}`.toLowerCase();
  if (/quota_exhausted|insufficient_quota|usage limit|credit balance|billing|exceeded your current quota|out of quota/.test(text)) return "quota_exhausted";
  if (/auth_expired|unauthenticated|not logged in|login required|token expired|invalid api key|unauthorized/.test(text)) return "auth_expired";
  if (/rate_limit|too many requests|429/.test(text)) return "rate_limited";
  if (/enoent|econnrefused|econnreset|epipe|unreachable|timeout|timed out/.test(text)) return "transport";
  return "unknown";
}

function mapCodexThreadState(status) {
  const type = typeof status === "string" ? status : status?.type;
  const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
  if ([type, ...flags].some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput")) return { state: "paused", pauseCode: "WAITING_ON_APPROVAL" };
  if (type === "systemError") return { state: "paused", pauseCode: "CODEX_SYSTEM_ERROR" };
  return { state: type === "active" ? "working" : "waiting", pauseCode: null };
}

const ACTION_TAG = /\[(?:NEED_HUMAN|NEED_INPUT|ACTION_REQUIRED|PERMISSION_REQUIRED)\]/i;
const ACTION_PATTERNS = [
  /(?:需要|请)(?:人工|[你您])(?:确认|授权|批准|许可|回复|补充)|(?:需要|请)(?:授权|批准|许可)|请确认(?:是否|后|以下)/,
  /(?:需要|请)(?:你|您)?.{0,4}(?:输入|提供)(?!\s*⟦code⟧)/,
  /(?:是否|能否|可否).{0,12}(?:授权|批准|允许|继续|启动|执行)[^。.!！\n]{0,24}[？?]/,
  /(?:尚未|还没|未|暂未|没有).{0,8}(?:开始|启动|执行).{0,40}(?:等待|需要|请|确认|授权|批准)/,
  /(?:等待(?:人工|用户|[你您])?|等[你您])(?:的)?(?:确认|授权|批准|回复|输入)/,
  /需要(?:申请|获得)(?:权限|授权|许可)/,
  /(?:已暂停|先暂停|暂不执行).{0,30}(?:确认|授权|批准|回复)/,
  /waiting\s+for\s+(?:your|human|user)\s+(?:approval|confirmation|input|permission|authorization|decision)/i,
  /need(?:s)?\s+(?:your|human|user)\s+(?:approval|confirmation|input|permission|authorization|decision)/i,
  /please\s+(?:confirm|approve|authorize|grant\s+permission)\s+(?:before|to\s+proceed|whether)/i,
  /(?:haven't|have\s+not|not)\s+started\s+yet.{0,40}(?:confirm|approv|authoriz|permission|awaiting)/i,
];

// Explicit tags anywhere win. Otherwise only the opening and closing prose count: a turn that stops to ask a human
// leads or ends with the question, while instructions such as "请输入 `npm test`" in a finished report must not pause it.
export function detectActionRequiredReply(output) {
  if (typeof output !== "string" || !output.trim()) return false;
  if (ACTION_TAG.test(output)) return true;
  const chars = [...output.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ⟦code⟧ ").trim()];
  const scope = chars.length <= 1200 ? chars.join("") : `${chars.slice(0, 600).join("")}\n${chars.slice(-600).join("")}`;
  return Boolean(scope) && ACTION_PATTERNS.some(re => re.test(scope));
}

export function extractCodexTurnText(turn) {
  if (!turn || !Array.isArray(turn.items)) return "";
  const messages = turn.items.filter(item => {
    if (!item || typeof item !== "object") return false;
    const role = String(item.role ?? "").toLowerCase();
    const type = String(item.type ?? "").toLowerCase();
    if (["user", "system", "developer"].includes(role) || ["usermessage", "user_message", "user"].includes(type)) return false;
    return /assistant|agent|agentmessage|response|output|(?:^|\b)message(?:\b|$)/.test(`${role} ${type}`);
  });
  const final = messages.filter(item => item.phase === "final_answer");
  const substantive = messages.filter(item => item.phase !== "commentary");
  const chunks = [];
  for (const item of final.length ? final : substantive.length ? substantive : messages) {
    if (typeof item.text === "string" && item.text.trim()) chunks.push(item.text);
    else if (typeof item.message === "string" && item.message.trim()) chunks.push(item.message);
    else if (Array.isArray(item.content)) {
      for (const part of item.content) if (typeof part?.text === "string" && part.text.trim()) chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

export function createCodexDesktopAdapter(descriptor, {
  env = process.env,
  relay = new NativeDesktopRelay({ env, socketPath: desktopTaskSocketPath(env) }),
  now = Date.now,
  turnStartGraceMs = 30000,
} = {}) {
  const callDesktop = (op, args) => relay.requestDesktop(op, args);
  const readThread = (threadId, outputs = false) => callDesktop("read_thread", outputs
    ? { threadId, hostId: "local", turnLimit: 3, includeOutputs: true, maxOutputCharsPerItem: 8000 }
    : { threadId, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 });

  const listSessions = async (cwd) => {
    try {
      const [projectsRes, threadsRes] = await Promise.all([callDesktop("list_projects", {}), callDesktop("list_threads", { limit: 50 })]);
      const projects = Array.isArray(projectsRes?.result?.projects) ? projectsRes.result.projects : [];
      const matches = directoryMatcher(cwd);
      const matchingProjectIds = new Set(projects.filter(p => matches(p.path)).map(p => p.projectId));
      const seen = new Set();
      const rows = [];
      for (const thread of [...(threadsRes?.result?.pinnedThreads ?? []), ...(threadsRes?.result?.threads ?? [])]) {
        if (!thread?.id || seen.has(thread.id) || thread.hostId !== "local") continue;
        if (!matches(thread.cwd)) continue;
        if (thread.projectId && matchingProjectIds.size && !matchingProjectIds.has(thread.projectId) && (!cwd || projects.some(p => p.projectId === thread.projectId))) continue;
        seen.add(thread.id);
        const mapped = mapCodexThreadState(thread.status);
        rows.push({ agentId: descriptor.agentId, sessionId: thread.id, title: thread.title ?? null, cwd: thread.cwd, state: mapped.state, pauseCode: mapped.pauseCode, nativeUiVisible: true });
      }
      return rows;
    } catch {
      return [];
    }
  };

  const probeSessionState = async (target) => {
    if (!target?.sessionId) return sessionIdRequired("Codex Desktop");
    try {
      const thread = (await readThread(target.sessionId))?.result?.thread;
      if (thread?.archived === true || thread?.status?.type === "archived") {
        return { state: "paused", pauseCode: "CODEX_THREAD_ARCHIVED", refuse: true, reason: "Codex Desktop thread is archived" };
      }
      return thread ? mapCodexThreadState(thread.status) : { state: "stopped", code: "CODEX_THREAD_NOT_FOUND" };
    } catch (error) {
      const code = error?.code ?? "";
      if (["RELAY_UNREACHABLE", "ENOENT", "ECONNREFUSED", "NATIVE_PIPE_UNAVAILABLE"].includes(code)) return { state: "stopped", code: "CODEX_DESKTOP_UNREACHABLE" };
      return { state: "stopped", code: code || "CODEX_PROBE_FAILED" };
    }
  };

  const dispatch = async (entry) => {
    const threadId = entry.target.sessionId;
    let pre;
    // Without the previous turn id, observation would mistake the last finished turn for this task's result.
    try { pre = await readThread(threadId); }
    catch (error) { throw notSent("RELAY_UNREACHABLE", `Codex Desktop thread could not be read before sending: ${error?.message ?? error}`); }
    let watermark = null;
    try { watermark = captureCodexRolloutWatermark({ threadId, expectedCwd: entry.target.cwd, desktopEvidence: { thread: pre?.result?.thread } }, { env }); } catch {}
    await callDesktop("send_message_to_thread", { threadId, prompt: entry.prompt });
    return {
      deliveryState: "sent",
      immediateComplete: false,
      adapterReceipt: { threadId, previousTurnId: pre?.result?.turns?.[0]?.id ?? null, watermark, dispatchedAt: now() },
    };
  };

  // Completed text that asks for permission is turned into a pause by the dispatcher.
  const observeCompletion = async (entry) => {
    let res;
    try { res = await readThread(entry.target.sessionId, true); } catch { return null; }
    const thread = res?.result?.thread;
    const mapped = mapCodexThreadState(thread?.status);
    if (mapped.state === "paused") return { status: "paused", pauseCode: mapped.pauseCode, reason: "Codex Desktop is waiting for user approval or input" };
    const receipt = entry.adapterReceipt ?? {};
    const latest = (Array.isArray(res?.result?.turns) ? res.result.turns : [])[0] ?? null;
    if (mapped.state === "working") {
      if (!latest || latest.id === receipt.previousTurnId) return RUNNING;
      const phase = latest.items?.at(-1)?.type ?? latest.status;
      const timestamp = latest?.updatedAt ?? thread?.updatedAt;
      const lastActivityAt = typeof timestamp === "number" && timestamp < 1e11 ? timestamp * 1000 : timestamp;
      return phase ? { status: "running", progress: { phase, lastActivityAt } } : RUNNING;
    }
    const rolloutText = (turnId) => {
      if (receipt.watermark?.status !== "available") return "";
      try {
        const rollout = readCodexNativeTurnResponse({ threadId: entry.target.sessionId, turnId, previousTurnId: receipt.previousTurnId ?? null,
          expectedCwd: entry.target.cwd, prompt: entry.prompt, watermark: receipt.watermark, desktopEvidence: { thread } }, { env });
        return rollout?.status === "completed" && rollout.text ? rollout.text : "";
      } catch {
        return "";
      }
    };
    if ((latest?.id ?? null) === (receipt.previousTurnId ?? null)) {
      if (now() - (receipt.dispatchedAt ?? 0) < turnStartGraceMs) return RUNNING;
      const text = rolloutText(null);
      return text ? { status: "completed", deliveryState: "sent", output: text } : {
        status: "failed", deliveryState: "unknown", output: null,
        diagnostic: { code: "CODEX_TURN_NOT_STARTED", reason: "Codex Desktop returned to idle without opening a new turn for this dispatch (the task has not started)." },
      };
    }
    const output = extractCodexTurnText(latest) || rolloutText(latest?.id ?? null);
    if (latest && ["failed", "interrupted"].includes(latest.status)) {
      return { status: "failed", deliveryState: "sent", output: output || null, diagnostic: {
        code: `CODEX_TURN_${latest.status.toUpperCase()}`,
        reason: latest.status === "interrupted" ? "Codex Desktop turn was interrupted before finishing." : latest.error?.message || "Codex Desktop turn failed.",
      } };
    }
    return { status: "completed", deliveryState: "sent", output };
  };

  return { listSessions, probeSessionState, dispatch, observeCompletion, dispose: async () => {} };
}

export function createClaudeDesktopAdapter(descriptor, {
  env = process.env,
  listSessionsFn = listClaudeSessions,
  readContextFn = (session) => readClaudeDesktopContext(session),
  readTasksFn = () => readClaudeDesktopTasks(),
  readInboundFn = (cwd) => readClaudeInboundPolicy(cwd),
  peerFactory = (opts) => new PeerEndpoint(opts),
  notify = () => {},
} = {}) {
  let peer = null;
  let peerStartPromise = null;
  const context = session => { try { return readContextFn(session); } catch { return null; } };
  const pending = session => peer?.unconfirmedReplies?.get(session.socket) > 0;

  const ensurePeer = async () => {
    if (!peer) {
      peer = peerFactory({ name: `agent-bridge-board-${process.pid}`, cwd: process.cwd(), signalExit: false, env, protectSocket: protectCurrentUserPipe });
      peer.onMessage?.(() => notify()); // a Claude reply or interruption wakes the board instead of waiting for the next poll
    }
    if (!peer.started) {
      peerStartPromise ??= Promise.resolve(peer.start()).finally(() => { peerStartPromise = null; });
      await peerStartPromise;
    }
    return peer;
  };

  const liveSessions = () => listSessionsFn().filter(s => s.alive && s.entrypoint === "claude-desktop");

  const taskIdOf = (match) => match.desktop?.taskId ?? match.session.hostSessionId ?? null;

  const matchLiveSession = (target) => {
    const allLive = liveSessions().filter(s => !target.cwd || sameDirectory(s.cwd, target.cwd)).map(session => ({ session, desktop: context(session) }));
    if (target.sessionId) {
      const exact = allLive.filter(m => m.session.sessionId === target.sessionId && (!target.taskId || taskIdOf(m) === target.taskId));
      if (exact.length > 0) return exact[0];
      if (target.taskId) {
        const byTask = allLive.filter(m => taskIdOf(m) === target.taskId);
        if (byTask.length === 1) return byTask[0];
      }
      return null;
    }
    if (target.taskId) {
      const byTask = allLive.filter(m => taskIdOf(m) === target.taskId);
      return byTask[0] ?? null;
    }
    if (allLive.length > 1) return { ambiguous: true };
    return allLive[0] ?? null;
  };

  const listSessions = async (cwd) => {
    const rows = [];
    const liveTaskIds = new Set();
    const matches = directoryMatcher(cwd);
    for (const session of liveSessions().filter(s => matches(s.cwd))) {
      const desktop = context(session);
      const taskId = desktop?.taskId ?? session.hostSessionId ?? null;
      if (taskId) liveTaskIds.add(taskId);
      rows.push({ agentId: descriptor.agentId, sessionId: session.sessionId, taskId, title: desktop?.title ?? session.name ?? null,
        cwd: session.cwd, state: pending(session) ? "working" : "waiting", nativeUiVisible: true });
    }
    try {
      for (const task of readTasksFn()) {
        if (task.isArchived !== false || liveTaskIds.has(task.taskId) || !matches(task.cwd)) continue;
        rows.push({ agentId: descriptor.agentId, sessionId: task.cliSessionId, taskId: task.taskId, title: task.title ?? null, cwd: task.cwd, state: "stopped", nativeUiVisible: true });
      }
    } catch {}
    return rows;
  };

  const probeSessionState = async (target) => {
    const matched = matchLiveSession(target);
    if (!matched) return { state: "stopped", code: "CLAUDE_SESSION_NOT_OPEN" };
    if (matched.ambiguous) {
      return { state: "paused", pauseCode: "CLAUDE_SESSION_AMBIGUOUS", refuse: true, reason: "Several Claude Desktop sessions are open in this project; pass sessionId (see list_board_sessions)" };
    }
    const inbound = readInboundFn(matched.session.cwd);
    if (inbound?.value === "refuse") return { state: "paused", pauseCode: "CLAUDE_INBOUND_REFUSED", refuse: true };
    if (inbound?.value === "hold") return { state: "paused", pauseCode: "CLAUDE_INBOUND_HOLD" };
    return { state: pending(matched.session) ? "working" : "waiting", session: matched.session, desktop: matched.desktop };
  };

  const dispatch = async (entry, { probe } = {}) => {
    const matched = probe?.session ? { session: probe.session, desktop: probe.desktop } : matchLiveSession(entry.target);
    if (!matched?.session) throw notSent("CLAUDE_SESSION_NOT_READY", "Claude Desktop session is not open");
    const endpoint = await ensurePeer();
    const outcome = await endpoint.sendAndWait(matched.session.socket, entry.prompt, { timeoutMs: 0, transcriptSession: { ...matched.session, desktop: matched.desktop } });
    return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { msgId: outcome.msgId, sessionId: matched.session.sessionId, socket: matched.session.socket } };
  };

  const observeCompletion = async (entry) => {
    const receipt = entry.adapterReceipt?.msgId && peer ? peer.readDelivery(entry.adapterReceipt.msgId) : null;
    // Reply matching lives in this process; after a relay restart or adapter reload it cannot recover.
    if (!receipt) {
      return { status: "unknown", deliveryState: "sent", diagnostic: { code: "CLAUDE_RECEIPT_LOST",
        reason: "The relay restarted or reloaded after delivery, so the Claude reply can no longer be matched; read the Claude session directly" } };
    }
    if (receipt.status === "reply_received") return { status: "completed", deliveryState: "sent", output: receipt.reply ?? "" };
    if (receipt.outcome === "unknown") {
      return { status: "unknown", deliveryState: "unknown", diagnostic: { code: receipt.reasonCode ?? "CLAUDE_DELIVERY_UNKNOWN", reason: receipt.reason ?? "Claude delivery outcome unknown" } };
    }
    if (receipt.status === "send_failed") {
      return { status: "failed", deliveryState: "not_sent", diagnostic: { code: receipt.reasonCode ?? "CLAUDE_SEND_FAILED", reason: receipt.reason ?? "Claude Desktop send failed" } };
    }
    return { status: "running", progress: { phase: receipt.status, lastActivityAt: receipt.sentAt } };
  };

  const dispose = async () => {
    if (!peer) return;
    const current = peer;
    peer = null;
    current.stop();
    await current.closed;
  };

  return { listSessions, probeSessionState, dispatch, observeCompletion, dispose };
}

export function createAntigravityDesktopAdapter(descriptor, {
  callDesktop = callAntigravityDesktop,
  listConversations = (opts) => listAntigravityConversations(opts),
} = {}) {
  const listSessions = async (cwd) => {
    try {
      const matches = directoryMatcher(cwd);
      return (await listConversations({ surface: "desktop", limit: 1000 }))
        .filter(row => matches(row.cwd))
        .map(row => ({ agentId: descriptor.agentId, sessionId: row.conversationId, title: row.title ?? null, cwd: row.cwd,
          state: row.status === "CASCADE_RUN_STATUS_IDLE" ? "waiting" : "working", nativeUiVisible: true }));
    } catch {
      return [];
    }
  };

  const probeSessionState = async (target) => {
    if (!target?.sessionId) return sessionIdRequired("Antigravity Desktop");
    try { await callDesktop({ operation: "status" }); } catch { return { state: "stopped", code: "ANTIGRAVITY_SIDECAR_UNAVAILABLE" }; }
    try {
      const row = (await listConversations({ surface: "desktop", limit: 1000 })).find(item => item.conversationId === target.sessionId);
      if (!row) return { state: "stopped", code: "ANTIGRAVITY_RECIPIENT_MISSING" };
      return row.status === "CASCADE_RUN_STATUS_IDLE" ? { state: "waiting", row } : { state: "working" };
    } catch {
      return { state: "stopped", code: "ANTIGRAVITY_PROBE_FAILED" };
    }
  };

  const dispatch = async (entry) => {
    await callDesktop({
      operation: "send",
      requestId: entry.requestId,
      conversationId: entry.target.sessionId,
      cwd: entry.target.cwd,
      sender: { provider: entry.rootOrigin?.agentId ?? "local-board", id: entry.rootOrigin?.sessionId ?? entry.requestId },
      prompt: entry.prompt,
    });
    return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { requestId: entry.requestId, conversationId: entry.target.sessionId } };
  };

  const observeCompletion = async (entry) => {
    let record;
    try { record = await callDesktop({ operation: "receipt", requestId: entry.adapterReceipt?.requestId ?? entry.requestId }); } catch { return RUNNING; }
    if (record?.status === "reply_received") return { status: "completed", deliveryState: "sent", output: record.result?.response ?? record.result?.reply ?? "" };
    if (record?.status === "failed") return { status: "failed", deliveryState: record.diagnostic?.deliveryState ?? "not_sent", diagnostic: record.diagnostic };
    if (record?.status === "unknown") return { status: "unknown", deliveryState: "unknown", diagnostic: record.diagnostic };
    const observation = record?.replyObservation;
    if (["ambiguous", "unavailable"].includes(observation?.status)) {
      const accepted = record.status === "accepted";
      return { status: "unknown", deliveryState: accepted ? "sent" : "unknown", diagnostic: { code: observation.code ?? "ANTIGRAVITY_OBSERVATION_FAILED",
        reason: accepted ? "Antigravity accepted the handoff but its reply could not be verified. Inspect the target conversation."
          : "Antigravity delivery could not be verified. Inspect the target conversation." } };
    }
    return observation?.progress ? { status: "running", progress: observation.progress } : RUNNING;
  };

  return { listSessions, probeSessionState, dispatch, observeCompletion, dispose: async () => {} };
}

// Built-in CLI agents run through the relay's background worker queue (readiness checks, worker identity,
// relay MCP grant, concurrency limits) instead of a second, unauthenticated spawn path.
export function createBuiltinCliAdapter(descriptor, { backgroundRelay = null } = {}) {
  const agent = descriptor.builtinProvider ?? descriptor.agentId;
  return {
    listSessions: async () => [],
    // While the relay drains for an update or its queue is saturated, hold board work instead of failing it.
    probeSessionState: async (_target, receipt) => {
      if (!backgroundRelay) return { state: "stopped", code: "BUILTIN_ADAPTER_MISSING" };
      if (receipt?.workerRequestId) {
        const job = backgroundRelay.jobs.get(receipt.workerRequestId);
        return { state: ["queued", "running"].includes(job?.status) ? "working" : "waiting" };
      }
      let queued = 0;
      for (const job of backgroundRelay.jobs?.values?.() ?? []) if (job.status === "queued") queued++;
      return backgroundRelay.accepting === false || queued >= (backgroundRelay.maxQueued ?? Infinity) ? { state: "working" } : { state: "waiting" };
    },
    dispatch: async (entry) => {
      if (!backgroundRelay) throw notSent("BUILTIN_ADAPTER_MISSING", `Built-in adapter "${agent}" is unavailable`);
      const job = backgroundRelay.enqueue({ kind: "local-client", id: "local-board" }, { agent, requestId: entry.requestId, prompt: entry.prompt, cwd: entry.target.cwd });
      return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { workerRequestId: job.requestId, agent } };
    },
    observeCompletion: async (entry) => {
      const job = backgroundRelay?.jobs.get(entry.adapterReceipt?.workerRequestId ?? entry.requestId);
      if (!job) return { status: "unknown", deliveryState: "unknown", diagnostic: { code: "WORKER_RECEIPT_NOT_FOUND", reason: "The background worker receipt is missing" } };
      if (job.status === "completed") return { status: "completed", deliveryState: "sent", output: job.output ?? "" };
      if (job.status === "failed" || job.status === "unknown") {
        return { status: job.status, deliveryState: job.deliveryState ?? "unknown",
          diagnostic: { code: job.diagnostic?.code ?? "WORKER_FAILED", reason: job.diagnostic?.reason ?? `Background ${agent} worker ended as ${job.status}` } };
      }
      return RUNNING;
    },
    dispose: async () => {},
  };
}

function cleanSpawnEnv(env, allowlist = []) {
  const allowed = new Set(allowlist);
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key) || !SANITIZE_ENV_PATTERN.test(key)));
}

export function createStdioCliAdapter(descriptor, { env = process.env } = {}) {
  const probeSessionState = async () => {
    try {
      fs.accessSync(descriptor.executable, fs.constants.X_OK);
      return { state: "waiting" };
    } catch {
      return { state: "stopped", code: "AGENT_EXECUTABLE_UNAVAILABLE" };
    }
  };

  const dispatch = (entry) => new Promise((resolve, reject) => {
    const templated = (descriptor.args ?? []).some(arg => arg.includes("{{prompt}}"));
    const args = (descriptor.args ?? []).map(arg => arg.replaceAll("{{prompt}}", entry.prompt));
    if (descriptor.promptMode === "arg" && !templated) args.push(entry.prompt);
    const stdin = descriptor.promptMode === "stdin";
    let child;
    try {
      child = spawn(descriptor.executable, args, { cwd: entry.target.cwd, env: cleanSpawnEnv(env, descriptor.envAllowlist), shell: false, windowsHide: true,
        detached: process.platform !== "win32", stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (error) {
      error.deliveryState = "not_sent";
      reject(error);
      return;
    }
    let spawned = false;
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const capture = (stream) => {
      const chunks = [];
      let bytes = 0;
      stream.on("data", chunk => {
        if (bytes >= MAX_CAPTURE_BYTES) return;
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - bytes);
        bytes += slice.length;
        chunks.push(slice);
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const timer = setTimeout(() => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else {
        child.kill("SIGKILL");
      }
      finish(reject, Object.assign(new Error(`CLI agent "${descriptor.agentId}" timed out after ${descriptor.timeoutMs}ms`),
        { code: "STDIO_CLI_TIMEOUT", deliveryState: spawned ? "unknown" : "not_sent" }));
    }, descriptor.timeoutMs ?? 180000);
    timer.unref();
    // A CLI that exits before reading stdin raises EPIPE on the stdin stream; unhandled, it would crash the relay.
    child.stdin?.on("error", () => {});
    child.once("spawn", () => {
      spawned = true;
      if (stdin) child.stdin.end(entry.prompt);
    });
    child.once("error", error => finish(reject, Object.assign(error, { deliveryState: spawned ? "unknown" : "not_sent" })));
    child.once("close", (code, signal) => {
      if (code === 0) {
        finish(resolve, { deliveryState: "sent", immediateComplete: true, output: stdout(), adapterReceipt: { pid: child.pid ?? null } });
        return;
      }
      const text = stderr();
      const err = Object.assign(new Error(text.trim() || `CLI agent "${descriptor.agentId}" exited with ${signal ?? `code ${code}`}`), { code: "STDIO_CLI_FAILED", stderr: text });
      const kind = classifyRuntimeFailure(err);
      err.deliveryState = kind === "quota_exhausted" || kind === "auth_expired" ? "not_sent" : "sent";
      finish(reject, err);
    });
  });

  return { listSessions: async () => [], probeSessionState, dispatch, observeCompletion: async () => RUNNING, dispose: async () => {} };
}

export function createDefaultAdapterFactories({ env = process.env, backgroundRelay = null } = {}) {
  return {
    "codex-desktop": (descriptor, ctx) => createCodexDesktopAdapter(descriptor, { env: ctx?.env ?? env }),
    "claude-desktop": (descriptor, ctx) => createClaudeDesktopAdapter(descriptor, { env: ctx?.env ?? env, notify: ctx?.notify }),
    "antigravity-desktop": (descriptor) => createAntigravityDesktopAdapter(descriptor),
    "builtin-cli": (descriptor) => createBuiltinCliAdapter(descriptor, { backgroundRelay }),
    "stdio-cli": (descriptor, ctx) => createStdioCliAdapter(descriptor, { env: ctx?.env ?? env }),
  };
}
