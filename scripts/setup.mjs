#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

import { configureRelay, privateRelayDirectory, readRelayConfiguration, relayPaths } from "../src/background-relay-config.mjs";
import { exitForVersionRequest } from "../src/cli-version.mjs";
import { isMainModule, stableNodeBin } from "../src/install-paths.mjs";
import { hasCodexDesktopApp, resolveCodexDesktopNodeBin } from "../src/platform.mjs";
import { assertPrivateRelayFile } from "../src/background-relay-storage.mjs";
import { editProjectGrant, readRegularConfigFile, updateProjectPolicy } from "../src/project-policy.mjs";
import { installBackgroundRelay } from "./install-background-relay.mjs";

const VERSION = "2.7.4";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANAGED_CODEX_SECTIONS = new Set([
  "mcp_servers.codex-native-relay",
  "mcp_servers.agent-bridge-local",
  "mcp_servers.agent-bridge-local.env",
  "mcp_servers.agents-bridge",
  "mcp_servers.agents-bridge.env",
]);

function homeDir(env = process.env) {
  return path.resolve(env.HOME || env.USERPROFILE || os.homedir());
}

function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function readJson(file) {
  const raw = readText(file);
  if (raw === null) return { exists: false, data: {} };
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return { exists: true, raw, data: parsed };
}

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, content, { encoding: "utf8", mode });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function stripTomlSections(raw, sectionNames) {
  if (!raw) return "";
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const header = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      skipping = sectionNames.has(header[1].trim());
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").replace(/\n+$/, "");
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function renderCodexSections({ nodeBin, codexNodeBin, mcpEntry, supervisorEntry }) {
  return [
    "[mcp_servers.codex-native-relay]",
    `command = ${tomlString(codexNodeBin)}`,
    `args = [${tomlString(supervisorEntry)}, "native-relay-companion.mjs"]`,
    'env_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]',
    "",
    "[mcp_servers.agents-bridge]",
    `command = ${tomlString(nodeBin)}`,
    `args = [${tomlString(mcpEntry)}]`,
    "",
    "[mcp_servers.agents-bridge.env]",
    'AGENT_BRIDGE_CALLER_AGENT = "codex-desktop"',
  ].join("\n");
}

function isBridgeMcpEntry(entry, mcpEntry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return args.some(arg => path.basename(arg) === "local-board-mcp.mjs" || arg === mcpEntry);
}

function claudeDesktopConfigPath(home, env, platform) {
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude", "claude_desktop_config.json");
}

function configureCodex({ home, env, platform, nodeBin, codexNodeBin, mcpEntry, supervisorEntry, check, dryRun }) {
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
  const installed = exists(codexHome) || (platform === "darwin" && hasCodexDesktopApp());
  const configFile = path.join(codexHome, "config.toml");
  if (!installed) {
    return { configured: true, status: "skipped", reason: "not_installed", path: configFile };
  }
  const current = readText(configFile);
  const base = stripTomlSections(current ?? "", MANAGED_CODEX_SECTIONS);
  const block = renderCodexSections({ nodeBin, codexNodeBin, mcpEntry, supervisorEntry });
  const next = (base ? `${base}\n\n${block}` : block) + "\n";
  const normalizedCurrent = (current ?? "").replace(/\r\n/g, "\n").replace(/\n*$/, "\n");
  const changed = current === null || normalizedCurrent !== next;
  if (!changed) {
    return { configured: true, status: "up-to-date", path: configFile };
  }
  if (check) return { configured: false, status: "needs-update", path: configFile };
  if (dryRun) return { configured: true, status: "would-update", path: configFile };
  atomicWrite(configFile, next, 0o600);
  return { configured: true, status: "configured", path: configFile };
}

function configureClaude({ home, env, platform, nodeBin, mcpEntry, check, dryRun }) {
  const claudeJsonFile = path.join(home, ".claude.json");
  const claudeDir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
  const desktopFile = claudeDesktopConfigPath(home, env, platform);
  const installed = exists(claudeJsonFile) || exists(claudeDir) || exists(path.dirname(desktopFile));
  if (!installed) {
    return { configured: true, status: "skipped", reason: "not_installed", path: claudeJsonFile };
  }

  const desiredEntry = {
    type: "stdio",
    command: nodeBin,
    args: [mcpEntry],
    env: { AGENT_BRIDGE_CALLER_AGENT: "claude-desktop" },
  };

  const { exists: hasMain, data: mainData } = readJson(claudeJsonFile);
  const mainServers = mainData.mcpServers && typeof mainData.mcpServers === "object" && !Array.isArray(mainData.mcpServers)
    ? { ...mainData.mcpServers }
    : {};
  let mainChanged = !hasMain;
  if (isBridgeMcpEntry(mainServers["agent-bridge-local"], mcpEntry)) {
    delete mainServers["agent-bridge-local"];
    mainChanged = true;
  }
  if (JSON.stringify(mainServers["agents-bridge"]) !== JSON.stringify(desiredEntry)) {
    mainServers["agents-bridge"] = desiredEntry;
    mainChanged = true;
  }

  let desktopChanged = false;
  let desktopData = null;
  if (exists(desktopFile)) {
    const desktop = readJson(desktopFile);
    desktopData = { ...desktop.data };
    if (desktopData.mcpServers && typeof desktopData.mcpServers === "object" && !Array.isArray(desktopData.mcpServers)) {
      const copy = { ...desktopData.mcpServers };
      for (const legacyKey of ["agent-bridge-local", "agents-bridge"]) {
        if (isBridgeMcpEntry(copy[legacyKey], mcpEntry)) {
          delete copy[legacyKey];
          desktopChanged = true;
        }
      }
      if (desktopChanged) desktopData.mcpServers = copy;
    }
  }

  const changed = mainChanged || desktopChanged;
  if (!changed) {
    return { configured: true, status: "up-to-date", path: claudeJsonFile };
  }
  if (check) {
    return { configured: false, status: "needs-update", path: claudeJsonFile, ...(desktopChanged ? { deduplicateDesktop: desktopFile } : {}) };
  }
  if (dryRun) {
    return { configured: true, status: "would-update", path: claudeJsonFile, ...(desktopChanged ? { deduplicateDesktop: desktopFile } : {}) };
  }
  if (mainChanged) {
    atomicWrite(claudeJsonFile, `${JSON.stringify({ ...mainData, mcpServers: mainServers }, null, 2)}\n`, 0o600);
  }
  if (desktopChanged && desktopData) {
    atomicWrite(desktopFile, `${JSON.stringify(desktopData, null, 2)}\n`, 0o600);
  }
  return { configured: true, status: "configured", path: claudeJsonFile, ...(desktopChanged ? { deduplicatedDesktop: desktopFile } : {}) };
}

function configureAntigravity({ home, nodeBin, mcpEntry, sidecarEntry, check, dryRun }) {
  const geminiConfig = path.join(home, ".gemini", "config");
  const agyState = path.join(home, ".gemini", "antigravity");
  const installed = exists(geminiConfig) || exists(agyState);
  const mcpFile = path.join(geminiConfig, "mcp_config.json");
  const sidecarFile = path.join(geminiConfig, "sidecars", "agents-bridge", "sidecar.json");
  const legacySidecarDir = path.join(geminiConfig, "sidecars", "codex-bridge");
  const legacySidecarFile = path.join(legacySidecarDir, "sidecar.json");
  const globalConfigFile = path.join(geminiConfig, "config.json");

  if (!installed) {
    return { configured: true, status: "skipped", reason: "not_installed", path: mcpFile };
  }

  const desiredMcp = {
    command: nodeBin,
    args: [mcpEntry],
    env: { AGENT_BRIDGE_CALLER_AGENT: "antigravity-desktop" },
  };
  const { exists: hasMcp, data: mcpData } = readJson(mcpFile);
  const mcpServers = mcpData.mcpServers && typeof mcpData.mcpServers === "object" && !Array.isArray(mcpData.mcpServers)
    ? { ...mcpData.mcpServers }
    : {};
  let mcpChanged = !hasMcp;
  if (isBridgeMcpEntry(mcpServers["agent-bridge"], mcpEntry)) {
    delete mcpServers["agent-bridge"];
    mcpChanged = true;
  }
  if (JSON.stringify(mcpServers["agents-bridge"]) !== JSON.stringify(desiredMcp)) {
    mcpServers["agents-bridge"] = desiredMcp;
    mcpChanged = true;
  }

  const desiredSidecar = {
    command: nodeBin,
    args: [sidecarEntry],
    restart_policy: "on-failure",
    display_name: "Agents Bridge Antigravity Sidecar",
  };
  const currentSidecar = exists(sidecarFile) ? readJson(sidecarFile).data : null;
  const sidecarChanged = JSON.stringify(currentSidecar) !== JSON.stringify(desiredSidecar);

  let removeLegacySidecar = false;
  if (exists(legacySidecarFile)) {
    try {
      const legacy = readJson(legacySidecarFile).data;
      const args = Array.isArray(legacy.args) ? legacy.args.map(String) : [];
      if (args.some(arg => path.basename(arg) === "antigravity-sidecar.mjs")) removeLegacySidecar = true;
    } catch {}
  }

  const { exists: hasGlobal, data: globalData } = readJson(globalConfigFile);
  const nextGlobal = { ...globalData };
  const sidecarsMap = nextGlobal.sidecars && typeof nextGlobal.sidecars === "object" && !Array.isArray(nextGlobal.sidecars)
    ? { ...nextGlobal.sidecars }
    : {};
  const legacySidecarEntry = removeLegacySidecar && sidecarsMap["codex-bridge"] && typeof sidecarsMap["codex-bridge"] === "object"
    ? sidecarsMap["codex-bridge"]
    : null;
  const baseSidecarEntry = sidecarsMap["agents-bridge"] && typeof sidecarsMap["agents-bridge"] === "object"
    ? sidecarsMap["agents-bridge"]
    : (legacySidecarEntry ?? { schemaVersion: 1 });
  const desiredGlobalSidecar = { ...baseSidecarEntry, enabled: true, schemaVersion: baseSidecarEntry.schemaVersion ?? 1 };
  let globalChanged = !hasGlobal || JSON.stringify(sidecarsMap["agents-bridge"]) !== JSON.stringify(desiredGlobalSidecar);
  sidecarsMap["agents-bridge"] = desiredGlobalSidecar;
  if (removeLegacySidecar && Object.hasOwn(sidecarsMap, "codex-bridge")) {
    delete sidecarsMap["codex-bridge"];
    globalChanged = true;
  }
  nextGlobal.sidecars = sidecarsMap;

  const changed = mcpChanged || sidecarChanged || removeLegacySidecar || globalChanged;
  if (!changed) {
    return { configured: true, status: "up-to-date", path: mcpFile, sidecar: sidecarFile };
  }
  if (check) {
    return { configured: false, status: "needs-update", path: mcpFile, sidecar: sidecarFile };
  }
  if (dryRun) {
    return { configured: true, status: "would-update", path: mcpFile, sidecar: sidecarFile };
  }
  if (mcpChanged) atomicWrite(mcpFile, `${JSON.stringify({ ...mcpData, mcpServers }, null, 2)}\n`, 0o600);
  if (sidecarChanged) atomicWrite(sidecarFile, `${JSON.stringify(desiredSidecar, null, 2)}\n`, 0o600);
  if (removeLegacySidecar) fs.rmSync(legacySidecarDir, { recursive: true, force: true });
  if (globalChanged) atomicWrite(globalConfigFile, `${JSON.stringify(nextGlobal, null, 2)}\n`, 0o600);
  return { configured: true, status: "configured", path: mcpFile, sidecar: sidecarFile };
}

function configurePolicy({ policyFile, allow, allowParent, check, dryRun }) {
  const hasEdits = allow.length > 0 || allowParent.length > 0;
  const policyExists = exists(policyFile);
  if (!hasEdits) {
    return policyExists
      ? { configured: true, status: "up-to-date", path: policyFile }
      : { configured: false, status: "missing", path: policyFile, hint: `Run "npm run setup -- --allow-parent ${path.dirname(ROOT)}" to authorize a workspace.` };
  }
  if (check) return { configured: false, status: "needs-update", path: policyFile };
  if (dryRun) return { configured: true, status: "would-update", path: policyFile, allow, allowParent };
  const updated = updateProjectPolicy(policyFile, (policy) => {
    for (const dir of allow) editProjectGrant(policy, "allow-project", dir);
    for (const dir of allowParent) editProjectGrant(policy, "allow-parent", dir);
  });
  return { configured: true, status: "configured", path: policyFile, grants: updated.grants.length };
}

export async function runSetup({
  env = process.env,
  platform = process.platform,
  root = ROOT,
  check = false,
  dryRun = false,
  skipRelay = false,
  allow = [],
  allowParent = [],
  installRelay = installBackgroundRelay,
} = {}) {
  const home = homeDir(env);
  const nodeBin = stableNodeBin(env);
  const codexNodeBin = resolveCodexDesktopNodeBin(undefined, { env, platform }).path;
  const mcpEntry = path.join(root, "src", "local-board-mcp.mjs");
  const supervisorEntry = path.join(root, "src", "mcp-supervisor.mjs");
  const sidecarEntry = path.join(root, "src", "antigravity-sidecar.mjs");
  const policyFile = relayPaths(env, platform).defaultPolicy;

  const codex = configureCodex({ home, env, platform, nodeBin, codexNodeBin, mcpEntry, supervisorEntry, check, dryRun });
  const claude = configureClaude({ home, env, platform, nodeBin, mcpEntry, check, dryRun });
  const antigravity = configureAntigravity({ home, nodeBin, mcpEntry, sidecarEntry, check, dryRun });
  const policy = configurePolicy({ policyFile, allow, allowParent, check, dryRun });
  let relay;
  if (skipRelay) {
    relay = { configured: true, status: "skipped", reason: "skip_relay" };
  } else {
    const relayConfigPaths = relayPaths(env, platform);
    const existingRelay = readRelayConfiguration({ env, platform, missing: true });
    if (!existingRelay && dryRun) {
      relay = { configured: true, status: "would-configure", path: relayConfigPaths.config };
    } else {
      if (!existingRelay && !check) {
        privateRelayDirectory(path.dirname(relayConfigPaths.root));
        privateRelayDirectory(relayConfigPaths.root);
        privateRelayDirectory(relayConfigPaths.jobs);
        configureRelay({ env, platform });
      }
      relay = await installRelay({ env, platform, root, check, dryRun });
    }
  }

  const ok = [codex, claude, antigravity].every(item => item.configured)
    && (relay.configured || relay.status === "skipped" || relay.code === "SERVICE_MASKED")
    && (!check || policy.configured);

  return {
    version: VERSION,
    root,
    mode: check ? "check" : dryRun ? "dry-run" : "install",
    ok,
    clients: { codex, claude, antigravity },
    policy,
    relay,
  };
}

function printBoardStatus() {
  const file = path.join(relayPaths().root, "board", "overview.json");
  if (!fs.existsSync(path.dirname(file)) || !assertPrivateRelayFile(file, { missing: true })) {
    process.stdout.write("No board overview has been recorded yet.\n");
    return;
  }
  const { schemaVersion, updatedAt, summary, attention, groups } = JSON.parse(readRegularConfigFile(file, { maxBytes: 4 * 1024 * 1024, label: "Board overview" }));
  if (schemaVersion !== 1 || !summary || !Array.isArray(attention) || !Array.isArray(groups)) throw new Error("Unsupported board overview");
  const lines = [`Board as of ${updatedAt} | ${summary.openGroups} open groups | ${summary.activeTasks} active tasks | ${summary.attentionCount} attention`];
  for (const item of attention.slice(0, 10)) lines.push(`[${item.severity}] #${item.seq} ${item.summary} — ${item.actionHint}`);
  const open = groups.filter(group => group.state !== "done");
  for (const group of open.slice(0, 10)) {
    lines.push(`[${group.state}] ${group.taskGroupId}  ${group.goal}`);
    for (const member of Object.values(group.participants)) lines.push(`  ${member.agentId} ${member.sessionId ?? "stateless"}  ${member.state}  ${member.now}`);
  }
  if (summary.attentionCount > 10 || summary.openGroups > 10) lines.push("Use get_board_overview to inspect more groups or alerts.");
  const printable = lines.map(line => stripVTControlCharacters(line).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "));
  process.stdout.write(printable.join("\n") + "\n");
}

function parseArgs(argv) {
  const opts = { check: false, dryRun: false, json: false, skipRelay: false, help: false, allow: [], allowParent: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--skip-relay") opts.skipRelay = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--allow" && argv[i + 1]) opts.allow.push(path.resolve(argv[++i]));
    else if (arg === "--allow-parent" && argv[i + 1]) opts.allowParent.push(path.resolve(argv[++i]));
    else throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  if (opts.check && opts.dryRun) throw new Error("Cannot combine --check and --dry-run");
  return opts;
}

function printSummary(result) {
  const lines = [`agents-bridge v${result.version} (${result.mode})`, `Root: ${result.root}`];
  for (const [name, info] of Object.entries(result.clients)) {
    lines.push(`- ${name}: ${info.status}${info.reason ? ` (${info.reason})` : ""} -> ${info.path}`);
  }
  lines.push(`- policy: ${result.policy.status} -> ${result.policy.path}${result.policy.hint ? ` (${result.policy.hint})` : ""}`);
  const relayState = result.relay.status === "skipped"
    ? "skipped"
    : result.relay.liveVerified
      ? `running (pid ${result.relay.pid})`
      : result.relay.configured
        ? "configured"
        : `error (${result.relay.code ?? "failed"})`;
  lines.push(`- relay: ${relayState}`);
  if (result.mode === "install" && result.ok) {
    lines.push("Next: Restart Codex / Claude / Antigravity if already open to activate updated MCP entries.");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  try {
    if (process.argv[2] === "status") {
      if (process.argv.length !== 3) throw new Error("Usage: agents-bridge status");
      printBoardStatus();
    } else {
      const opts = parseArgs(process.argv.slice(2));
      if (opts.help) {
        process.stdout.write(
          "Usage: agents-bridge [--check|--dry-run] [--json] [--allow <dir>] [--allow-parent <dir>] [--skip-relay]\n       agents-bridge status\n",
        );
        process.exit(0);
      }
      const result = await runSetup(opts);
      if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else printSummary(result);
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 2;
  }
}
