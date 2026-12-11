#!/usr/bin/env node
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { antigravityBridgeDirectory, serveAntigravityDesktop } from "./antigravity-ipc.mjs";
import { AntigravityDeliveries } from "./antigravity-deliveries.mjs";
import { listAntigravityConversations, observeAntigravityDelivery, runAgentApi, sanitizeAntigravityMetadata } from "./antigravity-desktop.mjs";
import { RELAY_UUID } from "./background-relay-config.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { readProcessAncestry } from "./claude-sender-context.mjs";
import { recheckCheckoutScope } from "./project-scope.mjs";
import { isValidAgentId } from "./local-agent-registry.mjs";

export async function createAntigravityParentGuard({ parentPid = process.ppid, inspect = readProcessAncestry } = {}) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1 || parentPid > 0xffffffff) throw new Error("Antigravity sidecar parent is unavailable; relaunch it from the native app");
  const read = async () => {
    const rows = await inspect({ parentPid, maxDepth: 1 });
    const row = rows?.[0];
    return rows?.length === 1 && row?.pid === parentPid && typeof row.processStart === "string" && row.processStart ? { pid: row.pid, processStart: row.processStart } : null;
  };
  let initial;
  try { initial = await read(); } catch {}
  if (!initial) throw new Error("Antigravity sidecar parent is unavailable; relaunch it from the native app");
  let unavailable = false;
  let pending;
  return async () => {
    if (!unavailable) {
      pending ??= (async () => {
        try {
          const current = await read();
          unavailable = !current || current.pid !== initial.pid || current.processStart !== initial.processStart;
        } catch { unavailable = true; }
      })();
      await pending;
      pending = undefined;
    }
    if (unavailable) throw Object.assign(new Error("Antigravity sidecar parent exited or changed; relaunch it from the native app"), { deliveryState: "not_sent" });
  };
}

export async function startAntigravitySidecar({ directory = antigravityBridgeDirectory(), env = process.env, createParentGuard = createAntigravityParentGuard, serve = serveAntigravityDesktop, parentCheckIntervalMs = 5000, onParentLost = () => {}, list = listAntigravityConversations, runNative = runAgentApi, observeDelivery = observeAntigravityDelivery } = {}) {
  if (!env.ANTIGRAVITY_AGENTAPI_EXE || !env.ANTIGRAVITY_LS_ADDRESS) throw new Error("Antigravity must launch this sidecar. Do not run it as a replacement app server.");
  const assertParent = await createParentGuard();
  const instanceId = randomUUID();
  const deliveries = new AntigravityDeliveries(path.join(directory, "desktop-deliveries"));
  const sending = new Set();
  let sidecar;
  let timer;
  let closing;
  let closed = false;
  let parentLost = false;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    return closing ??= Promise.resolve().then(() => sidecar?.close());
  };
  const checkParent = async () => {
    try { await assertParent(); }
    catch (error) {
      if (!parentLost) { parentLost = true; void close().then(onParentLost); }
      throw error;
    }
  };
  sidecar = await serve(async (request) => {
    await checkParent();
    if (!request || typeof request !== "object") throw new Error("Invalid sidecar request");
    if (request.instanceId !== undefined && request.instanceId !== instanceId) throw Object.assign(new Error("The selected Antigravity sidecar changed"), { deliveryState: "not_sent" });
    if (request.operation === "fleet-status") return { instanceId };
    if (request.operation === "status") return { available: true, transport: "native-agentapi", permissionPolicy: "native-unchanged" };
    if (request.operation === "list") return listAntigravityConversations({ surface: "desktop" });
    if (request.operation === "read") {
      const records = await listAntigravityConversations({ surface: "desktop" });
      const record = records.find((item) => item.conversationId === request.conversationId);
      if (!record) throw new Error("Exact Antigravity Desktop conversation not found");
      const native = sanitizeAntigravityMetadata(await runAgentApi({ command: "metadata", conversationId: request.conversationId, env }), request.conversationId);
      return { ...record, ...native };
    }
    if (request.operation === "receipt") return deliveries.refresh(request.requestId, observeDelivery);
    if (request.operation === "send" && typeof request.prompt === "string" && request.prompt.length > 30000) {
      throw Object.assign(new Error("Antigravity prompt exceeds 30000 characters"), { code: "ANTIGRAVITY_PROMPT_TOO_LARGE", deliveryState: "not_sent" });
    }
    if (request.operation !== "send" || !RELAY_UUID.test(request.requestId ?? "") || !RELAY_UUID.test(request.conversationId ?? "") || typeof request.prompt !== "string" || !request.prompt.trim() || request.prompt.includes("\0")
      || typeof request.cwd !== "string" || !path.isAbsolute(request.cwd) || !request.sender || !isValidAgentId(request.sender.provider)
      || typeof request.sender.id !== "string" || !request.sender.id) throw Object.assign(new Error("Invalid Antigravity delivery request"), { code: "ANTIGRAVITY_INVALID_REQUEST", deliveryState: "not_sent" });
    return deliveries.dispatch({ requestId: request.requestId, surface: "desktop", conversationId: request.conversationId, cwd: request.cwd, sender: request.sender, prompt: request.prompt }, async () => {
      await checkParent();
      if (sending.has(request.conversationId)) throw Object.assign(new Error("Another delivery is pending for this conversation"), { deliveryState: "not_sent" });
      sending.add(request.conversationId);
      try { return await runNative({ command: "send", conversationId: request.conversationId, expectedCwd: request.cwd, prompt: request.prompt, env,
        beforeDispatch: (observation) => {
          if (request.expectedProjectId !== undefined && observation?.projectId !== request.expectedProjectId) throw Object.assign(new Error("The selected Antigravity project changed"), { deliveryState: "not_sent" });
          if (request.projectScope) {
            if (request.cwd !== request.projectScope.recipient?.path) throw Object.assign(new Error("The Antigravity worktree does not match the selected checkout"), { deliveryState: "not_sent" });
            recheckCheckoutScope(request.projectScope);
          }
          return deliveries.captureObservation(request.requestId, observation);
        } }); }
      finally { sending.delete(request.conversationId); }
    });
  }, { directory });
  try { await checkParent(); } catch (error) { await close(); throw error; }
  const schedule = () => {
    if (closed) return;
    timer = setTimeout(async () => {
      try { await checkParent(); } catch { return; }
      schedule();
    }, parentCheckIntervalMs);
    timer.unref();
  };
  schedule();
  return { ...sidecar, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  exitForVersionRequest(import.meta.url);
  const sidecar = await startAntigravitySidecar({ onParentLost: () => process.exit(0) });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void sidecar.close().then(() => process.exit(0)); });
}
