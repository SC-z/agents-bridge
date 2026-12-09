import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LocalAgentRegistry,
  agentsConfigPath,
  defaultAgentsConfig,
  isValidAgentId,
  readAgentsConfigFile,
} from "../src/local-agent-registry.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-agent-registry-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePrivateJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

test("default built-in local agents load without any account files or config file", async (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, "agents.json");
  const registry = new LocalAgentRegistry({
    configPath,
    adapterFactories: {
      "codex-desktop": (d) => ({ id: d.agentId }),
      "claude-desktop": (d) => ({ id: d.agentId }),
      "antigravity-desktop": (d) => ({ id: d.agentId }),
      "builtin-cli": (d) => ({ id: d.agentId }),
    },
  });
  const result = registry.load();
  assert.equal(result.changed, true);
  assert.deepEqual(Object.keys(defaultAgentsConfig()).sort(), [
    "antigravity",
    "antigravity-desktop",
    "claude",
    "claude-desktop",
    "codex",
    "codex-desktop",
  ]);
  const claudeDesktop = registry.get("claude-desktop");
  assert.equal(claudeDesktop.status, "active");
  assert.equal(claudeDesktop.capabilities.nativeUiVisible, true);
  assert.equal(claudeDesktop.capabilities.authProbeMode, "none");
  assert.equal(registry.canAcceptQueue("codex-desktop").ok, true);
  assert.equal(registry.canAcceptQueue("nonexistent").code, "AGENT_NOT_REGISTERED");
  await registry.dispose();
});

test("rejects remote locality and credential/account keys", (t) => {
  const dir = makeTempDir(t);
  const remoteFile = path.join(dir, "remote.json");
  writePrivateJson(remoteFile, {
    schemaVersion: 1,
    agents: {
      "remote-codex": { locality: "remote", hostId: "lab-box", adapterType: "stdio-cli", executable: "/usr/bin/env" },
    },
  });
  assert.throws(() => readAgentsConfigFile(remoteFile), (err) => err.code === "REMOTE_TRANSPORT_UNSUPPORTED");

  const credFile = path.join(dir, "creds.json");
  writePrivateJson(credFile, {
    schemaVersion: 1,
    agents: {
      "my-cli": { adapterType: "stdio-cli", executable: "/usr/bin/env", apiKey: "secret" },
    },
  });
  assert.throws(() => readAgentsConfigFile(credFile), (err) => err.code === "AGENTS_CONFIG_CREDENTIAL_FORBIDDEN");
});

test("supports hot-add, hot-disable, hot-remove tombstone, re-add, and degraded pause/resume", async (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, "agents.json");
  let disposed = [];
  const makeFactory = (type) => (desc) => ({
    type,
    agentId: desc.agentId,
    dispose: () => { disposed.push(desc.agentId); },
  });
  const registry = new LocalAgentRegistry({
    configPath,
    adapterFactories: {
      "codex-desktop": makeFactory("codex-desktop"),
      "claude-desktop": makeFactory("claude-desktop"),
      "antigravity-desktop": makeFactory("antigravity-desktop"),
      "builtin-cli": makeFactory("builtin-cli"),
      "stdio-cli": makeFactory("stdio-cli"),
    },
  });

  writePrivateJson(configPath, {
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {
      "gemini-cli": {
        adapterType: "stdio-cli",
        executable: process.execPath,
        args: ["-e", "console.log('ok')"],
        promptMode: "stdin",
      },
    },
  });
  registry.load();
  assert.equal(registry.get("gemini-cli").status, "active");
  assert.equal(registry.canAcceptQueue("gemini-cli").ok, true);

  // Runtime quota degradation blocks new queue admission while preserving registration
  assert.equal(registry.markDegraded("gemini-cli", "AGENT_QUOTA_EXHAUSTED", "Monthly quota exhausted"), true);
  assert.equal(registry.get("gemini-cli").status, "degraded");
  assert.equal(registry.canAcceptQueue("gemini-cli").code, "AGENT_QUOTA_EXHAUSTED");
  assert.equal(registry.clearDegraded("gemini-cli"), true);
  assert.equal(registry.get("gemini-cli").status, "active");

  // Disable via config hot-reload
  writePrivateJson(configPath, {
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {
      "gemini-cli": {
        enabled: false,
        adapterType: "stdio-cli",
        executable: process.execPath,
      },
    },
  });
  const disabledDiff = registry.reloadIfChanged();
  assert.deepEqual(disabledDiff.disabled, ["gemini-cli"]);
  assert.equal(registry.canAcceptQueue("gemini-cli").code, "AGENT_DISABLED");
  assert.ok(disposed.includes("gemini-cli"));

  // Remove via config hot-reload -> tombstoned as deregistered (not deleted)
  writePrivateJson(configPath, {
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {},
  });
  const removedDiff = registry.reloadIfChanged();
  assert.deepEqual(removedDiff.removed, ["gemini-cli"]);
  assert.equal(registry.get("gemini-cli").status, "deregistered");
  assert.equal(registry.canAcceptQueue("gemini-cli").code, "AGENT_DEREGISTERED");
  assert.ok(registry.list().some((item) => item.agentId === "gemini-cli" && item.status === "deregistered"));

  // Re-add via config hot-reload -> active again
  writePrivateJson(configPath, {
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {
      "gemini-cli": {
        adapterType: "stdio-cli",
        executable: process.execPath,
      },
    },
  });
  const readdDiff = registry.reloadIfChanged();
  assert.deepEqual(readdDiff.enabled, ["gemini-cli"]);
  assert.equal(registry.get("gemini-cli").status, "active");
  await registry.dispose();
});

test("agentsConfigPath validates overrides and agentId syntax", () => {
  assert.equal(isValidAgentId("gemini-cli.2"), true);
  assert.equal(isValidAgentId("../bad"), false);
  assert.equal(isValidAgentId("Upper"), false);
  assert.throws(() => agentsConfigPath({ env: { AGENT_BRIDGE_AGENTS_CONFIG: "relative/agents.json" } }), (e) => e.code === "AGENTS_CONFIG_INVALID");
});
