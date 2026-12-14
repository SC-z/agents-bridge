import { classifyRuntimeFailure, detectActionRequiredReply } from "./local-board-adapters.mjs";
import { PERMISSION_PAUSE } from "./local-board-store.mjs";
import { LocalBoardMonitor } from "./local-board-monitor.mjs";
import { LocalBoardNarrator } from "./local-board-narrator.mjs";

const REQUEUE_CODES = new Set(["PEER_REPLY_PENDING", "ANTIGRAVITY_RECIPIENT_BUSY", "RELAY_UNREACHABLE"]);
const MAX_TRANSPORT_RETRIES = 20; // a socket that refuses every unsent write stops being "transient" after ~40s of ticks
const PERMISSION_REASON = "Target agent ended its turn waiting for human permission or confirmation.";

// Adapters report "not sent" as deliveryState ("not_sent", or "not-sent" from the CLI workers) or, like the
// Codex relay and Claude peer, as sent === false.
const deliveryOf = (error) => {
  const state = error?.deliveryState === "not-sent" ? "not_sent" : error?.deliveryState;
  if (["not_sent", "sent", "unknown"].includes(state)) return state;
  return error?.sent === false ? "not_sent" : error?.sent === true ? "sent" : "unknown";
};

export class LocalBoardDispatcher {
  constructor({ store, registry, scope, activeTickMs = 2000, maxConcurrent = 8, sessionSettleMs = 30000, stoppedNoticeAfterMs = 60000, stuckNoticeAfterMs = 30000, onStuckNotice = null, logger = () => {}, monitorIntervalMs = 15000, ...monitorOptions } = {}) {
    Object.assign(this, { store, registry, scope, activeTickMs, maxConcurrent, sessionSettleMs, stoppedNoticeAfterMs, logger });
    this.timer = null;
    this.stopped = false;
    this.wakeQueued = false;
    this.inFlight = new Map(); // "s:<sessionKey>" (dispatch) or "o:<seq>" (observe) -> seq
    this.monitorIntervalMs = monitorIntervalMs;
    this.nextSweepAt = 0;
    this.monitor = new LocalBoardMonitor({ ...monitorOptions, store, stuckAlertMs: monitorOptions.stuckAlertMs ?? stuckNoticeAfterMs,
      probe: (target, receipt) => registry.get(target.agentId)?.adapter?.probeSessionState(target, receipt),
      observe: entry => this.#run("o:" + entry.seq, entry.seq, () => this.#observe(entry)),
      recover: (entry, payload) => this.#emit(entry, payload), onStuckNotice,
      onAlert: item => {
        logger("Board stall #" + item.seq + " " + JSON.stringify(item));
        monitorOptions.onAlert?.(item);
      } });
    this.narrator = new LocalBoardNarrator(store, this.monitor);
    this.store.onTransition = () => {
      if (this.projectionPending || this.stopped) return;
      this.projectionPending = true;
      queueMicrotask(() => {
        this.projectionPending = false;
        if (!this.stopped) this.#project();
      });
    };
    if (registry) registry.onActivity = () => this.wake();
  }

  #project() {
    try { this.narrator.write(); }
    catch (error) { this.logger("Board overview write failed: " + error.message); }
  }

  async sweep() {
    const findings = await this.monitor.sweep();
    if (!this.stopped) this.#project();
    return findings;
  }

  hasHotReloadBlockingWork() {
    if (this.inFlight.size) return true;
    for (const entry of this.store.entries.values()) {
      if (entry.status === "dispatching" || (entry.status === "accepted" && entry.target.agentId === "claude-desktop")) return true;
    }
    return false;
  }

  hasActiveWork() {
    return this.store.hasActiveWork();
  }

  start() {
    this.stopped = false;
    this.#project();
    this.wake();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  wake() {
    if (this.stopped || this.wakeQueued) return;
    this.wakeQueued = true;
    setImmediate(() => {
      this.wakeQueued = false;
      if (!this.stopped) void this.tick();
    });
  }

  // Apply an agents.json diff to queued work. Every reload path must go through here or resumes get lost.
  syncRegistry(diff = this.registry.reloadIfChanged()) {
    for (const id of diff.removed ?? []) this.store.pauseQueuedForAgent(id, "AGENT_DEREGISTERED", `Agent "${id}" was removed from agents configuration`);
    for (const id of diff.disabled ?? []) this.store.pauseQueuedForAgent(id, "AGENT_DISABLED", `Agent "${id}" was disabled in agents configuration`);
    for (const id of [...(diff.added ?? []), ...(diff.enabled ?? [])]) this.store.resumePausedForAgent(id);
    if (diff.changed) this.wake();
    return diff;
  }

  // Bookkeeping runs synchronously; dispatch (per session) and observation (per entry) run concurrently,
  // so one slow target never delays another. Awaiting tick() waits for the work this pass started.
  async tick() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = null;
    const work = [];
    try {
      this.syncRegistry();
      this.store.sweepExpired(new Set(this.inFlight.values()));
      if (this.store.nowMs() >= this.nextSweepAt) {
        this.nextSweepAt = this.store.nowMs() + this.monitorIntervalMs;
        work.push(this.sweep().catch(error => this.logger("Board monitor failed: " + error.message)));
      }
      this.#flushNotifications();
      let dispatching = [...this.inFlight.keys()].filter(key => key.startsWith("s:")).length;
      for (const sessionKey of this.store.queuedSessionKeys()) {
        if (this.draining || dispatching >= this.maxConcurrent) break;
        const entry = this.store.nextDrainable(sessionKey);
        if (entry && this.#settling(sessionKey)) continue;
        const task = entry && this.#run(`s:${sessionKey}`, entry.seq, () => this.#dispatch(entry));
        if (task) { work.push(task); dispatching++; }
      }
      for (const entry of this.store.listEntries({ status: "accepted", limit: this.store.maxEntries })) {
        work.push(this.#run(`o:${entry.seq}`, entry.seq, () => this.#observe(entry)));
      }
    } catch (error) {
      this.logger(`local board tick error: ${error?.message ?? error}`);
    }
    const active = this.store.hasActiveWork();
    const monitorNeeded = active || !this.store.pendingNotifications().next().done || [...this.store.entries.values()].some(entry => this.store.groups.get(entry.taskGroupId)?.status === "open"
      && (entry.status === "paused" || (entry.status === "unknown" && !entry.resolution && entry.deliveryState !== "sent")));
    if (!this.stopped && !this.timer && monitorNeeded) {
      this.timer = setTimeout(() => { this.timer = null; void this.tick(); }, active ? Math.min(this.activeTickMs, this.monitorIntervalMs) : this.monitorIntervalMs);
      this.timer.unref?.();
    }
    await Promise.all(work);
  }

  // A conversation that was just handed a task may still report idle until its turn starts (Codex allows up to
  // 30s). Probing it again right away would push the next prompt into the same turn, so hold the session until
  // the earlier task finishes or the settle window ends; after that the probe's working/waiting answer decides.
  #settling(sessionKey) {
    const cutoff = this.store.nowMs() - this.sessionSettleMs;
    return this.store.listEntries({ sessionKey, status: "accepted", limit: this.store.maxEntries })
      .some(entry => entry.target.sessionId && (entry.acceptedAtMs ?? Date.parse(entry.updatedAt)) > cutoff);
  }

  #run(key, seq, task) {
    if (this.inFlight.has(key)) return null;
    this.inFlight.set(key, seq);
    return (async () => {
      let progressed = false;
      try { progressed = await task(); }
      catch (error) { this.logger(`local board ${key} failed: ${error?.message ?? error}`); }
      finally { this.inFlight.delete(key); }
      if (progressed) this.wake();
    })();
  }

  #emit(entry, payload) {
    if (!entry.notifyOnFinish || !entry.replyTo) return null;
    const replyAgent = this.registry.get(entry.replyTo.agentId);
    return this.store.enqueueCallback(entry.seq, { ...payload, orphaned: !replyAgent || replyAgent.status === "deregistered" });
  }

  // Emit every callback the board owes (terminal results, permission and availability pauses).
  #flushNotifications() {
    let emitted = false;
    for (const { entry, payload } of [...this.store.pendingNotifications()]) {
      try { emitted = Boolean(this.#emit(entry, payload)) || emitted; }
      catch (error) { this.logger(`callback for #${entry.seq} deferred: ${error?.message ?? error}`); }
    }
    return emitted;
  }

  #settle(seq, { status, deliveryState, output = null, diagnostic = null }) {
    if (status === "completed" && this.store.entries.get(seq)?.kind === "task" && detectActionRequiredReply(output)) {
      this.store.markPaused(seq, { pauseCode: PERMISSION_PAUSE, pauseReason: PERMISSION_REASON, output, diagnostic: { code: PERMISSION_PAUSE, reason: PERMISSION_REASON } });
    } else {
      this.store.markTerminal(seq, { status, deliveryState, output, diagnostic });
    }
    this.#flushNotifications();
    return true;
  }

  async #dispatch(entry) {
    const agentId = entry.target.agentId;
    const reg = this.registry.get(agentId);
    if (!reg || reg.status !== "active" || !reg.adapter) {
      const code = !reg ? "AGENT_NOT_REGISTERED" : reg.status === "deregistered" ? "AGENT_DEREGISTERED"
        : reg.status === "disabled" ? "AGENT_DISABLED" : reg.degraded?.code ?? "AGENT_UNAVAILABLE";
      this.store.pauseQueuedForAgent(agentId, code, reg?.degraded?.reason ?? `Agent "${agentId}" is ${reg?.status ?? "not registered"}`);
      return this.#flushNotifications();
    }
    const probe = await reg.adapter.probeSessionState(entry.target);
    this.store.setSessionState(entry.sessionKey, probe.state, probe.pauseCode ?? null);
    if (probe.state === "paused" && probe.refuse) {
      return this.#settle(entry.seq, { status: "refused", deliveryState: "not_sent",
        diagnostic: { code: probe.pauseCode ?? "AGENT_REFUSED", reason: probe.reason ?? "Target refused inbound delivery", deliveryState: "not_sent" } });
    }
    if (probe.state === "paused" && probe.pauseCode === "WAITING_ON_APPROVAL") {
      return Boolean(this.#emit(entry, { status: "paused", noticeKind: "needs_attention",
        diagnostic: { code: probe.pauseCode, reason: probe.reason ?? "Target session is waiting for human approval or input" } }));
    }
    if (probe.state === "stopped" && entry.target.sessionId) {
      const missing = ["ANTIGRAVITY_RECIPIENT_MISSING", "CODEX_THREAD_NOT_FOUND", "CLAUDE_SESSION_NOT_READY"].includes(probe.code);
      if (missing || (this.store.nowMs() - (Date.parse(entry.createdAt) || 0) >= this.stoppedNoticeAfterMs)) {
        const noticed = Boolean(this.#emit(entry, { status: "queued", noticeKind: "target_stopped",
          diagnostic: { code: probe.code ?? "TARGET_SESSION_STOPPED", reason: probe.reason ?? "Target session is currently stopped or closed; task remains queued until reopened or cancelled." } }));
        if (noticed) this.wake();
        return noticed;
      }
    }
    if (probe.state !== "waiting") return false;
    // Callbacks only report back to the session that asked; they never grant access to a new project.
    if (entry.kind === "task") {
      try { this.scope.capture(entry.target.cwd); } catch (error) {
        return this.#settle(entry.seq, { status: "refused", deliveryState: "not_sent",
          diagnostic: { code: "PROJECT_SCOPE_REVOKED", reason: error.message, deliveryState: "not_sent" } });
      }
    }
    this.store.beginDispatch(entry.seq);
    let result;
    try {
      result = await reg.adapter.dispatch(entry, { probe });
    } catch (error) {
      return this.#dispatchFailed(entry, error);
    }
    if (result?.immediateComplete) return this.#settle(entry.seq, { status: "completed", deliveryState: "sent", output: result.output ?? "" });
    const accepted = this.store.markAccepted(entry.seq, result?.adapterReceipt ?? null);
    await this.#run(`o:${entry.seq}`, entry.seq, () => this.#observe(accepted));
    return true;
  }

  #dispatchFailed(entry, error) {
    const delivery = deliveryOf(error);
    const agentId = entry.target.agentId;
    const kind = classifyRuntimeFailure(error);
    // Busy targets requeue indefinitely; an unsent transport failure (socket gone before the write) retries a bounded number of times.
    if (delivery === "not_sent" && (REQUEUE_CODES.has(String(error?.code ?? "")) || (kind === "transport" && entry.attempts < MAX_TRANSPORT_RETRIES))) {
      this.store.requeueUnsent(entry.seq);
      this.store.setSessionState(entry.sessionKey, "working", null);
      return false;
    }
    if (delivery === "not_sent" && (kind === "quota_exhausted" || kind === "auth_expired")) {
      const code = kind === "quota_exhausted" ? "AGENT_QUOTA_EXHAUSTED" : "AGENT_AUTH_REQUIRED";
      this.registry.markDegraded(agentId, code, error.message);
      this.store.requeueUnsent(entry.seq, error.message);
      this.store.pauseQueuedForAgent(agentId, code, error.message);
      this.#flushNotifications();
      return true;
    }
    // A known send that then failed (e.g. a CLI exiting non-zero) is "failed"; only an uncertain send is "unknown".
    const status = delivery === "unknown" ? "unknown" : "failed";
    return this.#settle(entry.seq, { status, deliveryState: delivery, diagnostic: {
      code: String(error?.code ?? (status === "unknown" ? "BOARD_DISPATCH_UNKNOWN" : "BOARD_DISPATCH_FAILED")),
      reason: String(error?.message ?? "Local board operation failed"),
      deliveryState: delivery,
    } });
  }

  async #observe(entry) {
    const adapter = this.registry.get(entry.target.agentId)?.adapter;
    if (!adapter?.observeCompletion) return false;
    const obs = await adapter.observeCompletion(entry);
    if (!obs) return false;
    if (obs.status === "running") {
      if (this.store.sessions.get(entry.sessionKey)?.pauseCode === "WAITING_ON_APPROVAL") {
        this.store.setSessionState(entry.sessionKey, "working");
      }
      if (obs.progress) this.store.updateProgress(entry.seq, obs.progress);
      return false;
    }
    if (obs.status === "paused") {
      if (obs.turnEnded || obs.pauseCode === PERMISSION_PAUSE) {
        const diagnostic = { code: obs.pauseCode ?? PERMISSION_PAUSE, reason: obs.reason ?? PERMISSION_REASON };
        this.store.markPaused(entry.seq, { pauseCode: diagnostic.code, pauseReason: diagnostic.reason, output: obs.output ?? null, diagnostic });
        this.#flushNotifications();
        return true;
      }
      const code = obs.pauseCode ?? "WAITING_ON_APPROVAL";
      this.store.setSessionState(entry.sessionKey, "paused", code);
      return Boolean(this.#emit(entry, { status: "paused", noticeKind: "needs_attention", output: obs.output ?? null,
        diagnostic: { code, reason: obs.reason ?? "Target session is waiting for human approval" } }));
    }
    if (!["completed", "failed", "unknown"].includes(obs.status)) return false;
    const session = this.store.sessions.get(entry.sessionKey);
    if (session?.pauseCode === "WAITING_ON_APPROVAL" || session?.sessionState === "working") {
      this.store.setSessionState(entry.sessionKey, "waiting");
    }
    return this.#settle(entry.seq, { status: obs.status, deliveryState: obs.deliveryState ?? (obs.status === "completed" ? "sent" : "unknown"),
      output: obs.output ?? null, diagnostic: obs.diagnostic ?? null });
  }
}
