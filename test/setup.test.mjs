import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readRelayConfiguration } from "../src/background-relay-config.mjs";
import { parseProjectPolicy } from "../src/project-policy.mjs";
import { runSetup } from "../scripts/setup.mjs";

function makeTempHome(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agents-bridge-setup-")));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("runSetup configures Codex, Claude (deduplicating Desktop), Antigravity, and project policy idempotently", async (t) => {
  const home = makeTempHome(t);
  const workspace = path.join(home, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  // Seed existing client directories & unrelated entries + legacy bridge leftovers
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexToml = path.join(codexDir, "config.toml");
  fs.writeFileSync(codexToml, [
    "# user comment",
    'model = "gpt-5"',
    "",
    "[mcp_servers.codegraph]",
    'command = "codegraph"',
    "",
    "[mcp_servers.agent-bridge-local]",
    'command = "old-node"',
    'args = ["/old/local-board-mcp.mjs"]',
    "",
    "[mcp_servers.agent-bridge-local.env]",
    'AGENT_BRIDGE_CALLER_AGENT = "codex-desktop"',
    "",
  ].join("\n"));

  const claudeJson = path.join(home, ".claude.json");
  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      codegraph: { command: "codegraph", args: ["serve"] },
      "agent-bridge-local": { command: "old", args: ["/old/local-board-mcp.mjs"] },
    },
  }, null, 2));

  const claudeDesktopDir = process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "Claude")
    : process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "Claude")
      : path.join(home, ".config", "Claude");
  fs.mkdirSync(claudeDesktopDir, { recursive: true });
  const claudeDesktopCfg = path.join(claudeDesktopDir, "claude_desktop_config.json");
  fs.writeFileSync(claudeDesktopCfg, JSON.stringify({
    mcpServers: {
      "agent-bridge-local": { command: "old", args: ["/old/local-board-mcp.mjs"] },
      keepMe: { command: "other" },
    },
    preferences: { theme: "dark" },
  }, null, 2));

  const geminiCfg = path.join(home, ".gemini", "config");
  const legacySidecarDir = path.join(geminiCfg, "sidecars", "codex-bridge");
  fs.mkdirSync(legacySidecarDir, { recursive: true });
  fs.writeFileSync(path.join(geminiCfg, "mcp_config.json"), JSON.stringify({
    mcpServers: {
      codegraph: { command: "codegraph" },
      "agent-bridge": { command: "old", args: ["/old/local-board-mcp.mjs"] },
    },
  }, null, 2));
  fs.writeFileSync(path.join(legacySidecarDir, "sidecar.json"), JSON.stringify({
    command: "old",
    args: ["/old/antigravity-sidecar.mjs"],
  }));
  fs.writeFileSync(path.join(geminiCfg, "config.json"), JSON.stringify({
    sidecars: { "codex-bridge": { enabled: true, projectId: "proj-1", schemaVersion: 1 } },
  }));

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CODEX_HOME: codexDir,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  };

  // Dry-run does not mutate any file
  const dry = await runSetup({ env, dryRun: true, allowParent: [workspace], installRelay: async () => ({ configured: true }) });
  assert.equal(dry.ok, true);
  assert.equal(dry.relay.status, "would-configure");
  assert.equal(readRelayConfiguration({ env, missing: true }), null);
  assert.equal(dry.clients.codex.status, "would-update");
  assert.equal(dry.clients.claude.status, "would-update");
  assert.equal(dry.clients.antigravity.status, "would-update");
  assert.match(fs.readFileSync(codexToml, "utf8"), /\[mcp_servers\.agent-bridge-local\]/);
  assert.equal(fs.existsSync(legacySidecarDir), true);

  // Real run writes everything & cleans legacy entries, initializing relay config.json before installRelay
  const applied = await runSetup({
    env,
    allowParent: [workspace],
    installRelay: async ({ env: relayEnv }) => {
      assert.ok(readRelayConfiguration({ env: relayEnv, missing: false }));
      return { configured: true, liveVerified: true, pid: 999 };
    },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.clients.codex.status, "configured");
  assert.equal(applied.clients.claude.status, "configured");
  assert.equal(applied.clients.antigravity.status, "configured");
  assert.equal(applied.policy.status, "configured");

  const nextToml = fs.readFileSync(codexToml, "utf8");
  assert.match(nextToml, /# user comment/);
  assert.match(nextToml, /\[mcp_servers\.codegraph\]/);
  assert.doesNotMatch(nextToml, /\[mcp_servers\.agent-bridge-local\]/);
  assert.match(nextToml, /\[mcp_servers\.codex-native-relay\]/);
  assert.match(nextToml, /\[mcp_servers\.agents-bridge\]/);

  const nextClaude = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
  assert.equal(nextClaude.mcpServers["agent-bridge-local"], undefined);
  assert.equal(nextClaude.mcpServers.codegraph.command, "codegraph");
  assert.equal(nextClaude.mcpServers["agents-bridge"].env.AGENT_BRIDGE_CALLER_AGENT, "claude-desktop");

  const nextClaudeDesktop = JSON.parse(fs.readFileSync(claudeDesktopCfg, "utf8"));
  assert.deepEqual(nextClaudeDesktop.mcpServers, { keepMe: { command: "other" } });
  assert.equal(nextClaudeDesktop.preferences.theme, "dark");

  const nextGeminiMcp = JSON.parse(fs.readFileSync(path.join(geminiCfg, "mcp_config.json"), "utf8"));
  assert.equal(nextGeminiMcp.mcpServers["agent-bridge"], undefined);
  assert.equal(nextGeminiMcp.mcpServers.codegraph.command, "codegraph");
  assert.equal(nextGeminiMcp.mcpServers["agents-bridge"].env.AGENT_BRIDGE_CALLER_AGENT, "antigravity-desktop");
  assert.equal(fs.existsSync(legacySidecarDir), false);
  assert.equal(fs.existsSync(path.join(geminiCfg, "sidecars", "agents-bridge", "sidecar.json")), true);

  const nextGeminiGlobal = JSON.parse(fs.readFileSync(path.join(geminiCfg, "config.json"), "utf8"));
  assert.equal(nextGeminiGlobal.sidecars["codex-bridge"], undefined);
  assert.equal(nextGeminiGlobal.sidecars["agents-bridge"].enabled, true);
  assert.equal(nextGeminiGlobal.sidecars["agents-bridge"].projectId, "proj-1");

  const policyRaw = fs.readFileSync(path.join(home, ".config", "agents-bridge", "projects.json"), "utf8");
  assert.equal(parseProjectPolicy(policyRaw).policy.grants[0].path, workspace);

  // Second run & --check are idempotent
  const second = await runSetup({ env, installRelay: async () => ({ configured: true, liveVerified: true, pid: 999 }) });
  assert.equal(second.clients.codex.status, "up-to-date");
  assert.equal(second.clients.claude.status, "up-to-date");
  assert.equal(second.clients.antigravity.status, "up-to-date");
  assert.equal(second.policy.status, "up-to-date");

  const checked = await runSetup({ env, check: true, installRelay: async () => ({ configured: true, liveVerified: true, pid: 999 }) });
  assert.equal(checked.ok, true);
  assert.equal(checked.clients.codex.configured, true);
  assert.equal(checked.clients.claude.configured, true);
  assert.equal(checked.clients.antigravity.configured, true);
});
