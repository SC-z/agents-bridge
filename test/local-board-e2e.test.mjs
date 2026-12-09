import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { configureRelay, relayFailure } from "../src/background-relay-config.mjs";
import { BackgroundRelay, serveBackgroundRelay } from "../src/background-relay.mjs";
import { createStdioCliAdapter } from "../src/local-board-adapters.mjs";
import { deterministicCallbackId } from "../src/local-board-store.mjs";
import { hermeticTestEnv } from "../scripts/run-tests.mjs";

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for E2E condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("local-board MCP + daemon handles busy queue, reverse callback, hot-add stdio-cli, and hot-remove", async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "local-board-e2e-")));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const project = path.join(base, "proj");
  fs.mkdirSync(project);

  const relayRoot = path.join(base, "relay");
  const agentsConfig = path.join(base, "agents.json");
  const env = {
    ...hermeticTestEnv(),
    HOME: base,
    USERPROFILE: base,
    AGENT_RELAY_DIRECTORY: relayRoot,
    AGENT_BRIDGE_AGENTS_CONFIG: agentsConfig,
  };
  const config = configureRelay({ env, projectPolicy: path.join(base, "projects.json") });
  const scope = {
    capture(candidate) {
      const resolved = fs.realpathSync.native(candidate);
      if (resolved !== project) throw relayFailure("WORKER_PROJECT_DENIED", "Unauthorized project", "not_sent");
      return { path: resolved, identity: `e2e:${resolved}` };
    },
    recheck(binding) {
      return binding;
    },
  };

  let claudeState = "working";
  let claudeDone = false;
  const callbacksDelivered = [];

  const boardAdapterFactories = {
    "claude-desktop": () => ({
      listSessions: async () => [{
        agentId: "claude-desktop",
        sessionId: "claude-sess-1",
        cwd: project,
        state: claudeState,
        nativeUiVisible: true,
      }],
      probeSessionState: async () => ({ state: claudeState }),
      dispatch: async () => ({ deliveryState: "sent", immediateComplete: false, adapterReceipt: { msgId: "msg-1" } }),
      observeCompletion: async () => claudeDone
        ? { status: "completed", deliveryState: "sent", output: "Claude verified fix" }
        : { status: "running" },
      dispose: async () => {},
    }),
    "antigravity-desktop": () => ({
      listSessions: async () => [{
        agentId: "antigravity-desktop",
        sessionId: "agy-sess-1",
        cwd: project,
        state: "waiting",
        nativeUiVisible: true,
      }],
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => {
        callbacksDelivered.push(entry.prompt);
        return { deliveryState: "sent", immediateComplete: true, output: "delivered" };
      },
      observeCompletion: async () => ({ status: "completed", deliveryState: "sent", output: "delivered" }),
      dispose: async () => {},
    }),
    "codex-desktop": () => ({ listSessions: async () => [], probeSessionState: async () => ({ state: "stopped" }), dispose: async () => {} }),
    "builtin-cli": () => ({ listSessions: async () => [], probeSessionState: async () => ({ state: "waiting" }), dispose: async () => {} }),
    "stdio-cli": (descriptor) => createStdioCliAdapter(descriptor, { env }),
  };

  const relay = new BackgroundRelay({ config, env, scope, adapters: {}, boardAdapterFactories });
  const transport = await serveBackgroundRelay(relay);
  await relay.initialize();
  relay.boardDispatcher.activeTickMs = 50;
  t.after(async () => {
    await relay.close();
    await transport.close();
  });

  const mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(import.meta.dirname, "../src/local-board-mcp.mjs")],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "local-board-e2e-client", version: "1.0.0" });
  await client.connect(mcpTransport);
  t.after(() => client.close());

  // 1. Account-free agent listing
  const agentsRes = await client.callTool({ name: "list_local_agents", arguments: {} });
  assert.equal(agentsRes.isError, undefined);
  assert.ok(agentsRes.structuredContent.agents.some((a) => a.agentId === "claude-desktop" && a.status === "active"));

  // 2. Send to busy claude-desktop -> queued immediately without error
  const req1 = randomUUID();
  const sendRes = await client.callTool({
    name: "send_board_task",
    arguments: {
      agentId: "claude-desktop",
      sessionId: "claude-sess-1",
      cwd: project,
      prompt: "check test suite",
      requestId: req1,
      replyTo: { agentId: "antigravity-desktop", sessionId: "agy-sess-1", cwd: project },
    },
  });
  assert.equal(sendRes.isError, undefined);
  assert.equal(sendRes.structuredContent.status, "queued");

  // Transition claude-desktop to idle and then complete -> reverse callback lands in antigravity-desktop
  claudeState = "waiting";
  await until(() => relay.boardStore.getByRequestId(req1)?.status === "accepted");
  claudeDone = true;
  await until(() => callbacksDelivered.length === 1);
  assert.match(callbacksDelivered[0], /Claude verified fix/);
  const cbEntry = relay.boardStore.getByRequestId(deterministicCallbackId(req1, "completed"));
  assert.equal(cbEntry.status, "completed");

  // 3. Hot-add a real stdio-cli agent via agents.json without restarting daemon
  const dummyScript = path.join(base, "dummy-agent.mjs");
  fs.writeFileSync(dummyScript, "let buf='';process.stdin.on('data',d=>buf+=d);process.stdin.on('end',()=>process.stdout.write('ECHO:'+buf.trim()));", { mode: 0o600 });
  fs.writeFileSync(agentsConfig, JSON.stringify({
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {
      "custom-cli": {
        adapterType: "stdio-cli",
        executable: process.execPath,
        args: [dummyScript],
        promptMode: "stdin",
      },
    },
  }), { mode: 0o600 });

  const reloadRes = await client.callTool({ name: "reload_local_agents", arguments: {} });
  assert.equal(reloadRes.isError, undefined);
  assert.ok(reloadRes.structuredContent.diff.added.includes("custom-cli"));

  const req2 = randomUUID();
  await client.callTool({
    name: "send_board_task",
    arguments: { agentId: "custom-cli", cwd: project, prompt: "hello-stdio", requestId: req2, notifyOnFinish: false },
  });
  const readRes = await client.callTool({ name: "read_board_delivery", arguments: { requestId: req2, waitSec: 5 } });
  assert.equal(readRes.isError, undefined);
  assert.equal(readRes.structuredContent.status, "completed");
  assert.equal(readRes.structuredContent.output, "ECHO:hello-stdio");

  // 4. Hot-remove custom-cli -> queued work pauses cleanly as AGENT_DEREGISTERED
  fs.writeFileSync(agentsConfig, JSON.stringify({ schemaVersion: 1, includeBuiltins: true, agents: {} }), { mode: 0o600 });
  await client.callTool({ name: "reload_local_agents", arguments: {} });
  const req3 = randomUUID();
  const afterRemove = await client.callTool({
    name: "send_board_task",
    arguments: { agentId: "custom-cli", cwd: project, prompt: "should fail cleanly", requestId: req3 },
  });
  assert.equal(afterRemove.isError, true);
  assert.equal(afterRemove.structuredContent.diagnostic.code, "AGENT_DEREGISTERED");
});
