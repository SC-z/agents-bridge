import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readProcessAncestry, runProcessInspector } from "../src/claude-sender-context.mjs";

const PRODUCTION_INSPECTION = { timeout: 5000, startupTimeout: 25000, readyMarker: "BRIDGE_ANCESTRY_READY", maxBuffer: 16384, windowsHide: true };

describe("bounded Windows native process ancestry", () => {
  const rows = [
    { pid: 200, parentPid: 100, processStart: "133100000000000000" },
    { pid: 100, parentPid: 0, processStart: "133000000000000000" },
  ];

  it("uses one hidden Toolhelp snapshot and native creation times, timing only the read against the five-second deadline", async () => {
    const calls = [];
    const actual = await readProcessAncestry({ platform: "win32", parentPid: 200, maxDepth: 100,
      run: async (...args) => { calls.push(args); return { stdout: JSON.stringify(rows) }; },
    });
    assert.deepEqual(actual, rows);
    assert.equal(calls.length, 1);
    const [shell, args, options] = calls[0];
    assert.match(shell, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    assert.deepEqual(args.slice(0, -1), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    assert.match(script, /\$PSModuleAutoLoadingPreference='None'; Import-Module -Name \(\[IO\.Path\]::Combine\(\$PSHOME,'Modules','Microsoft\.PowerShell\.Utility','Microsoft\.PowerShell\.Utility\.psd1'\)\) -ErrorAction Stop; Add-Type/);
    assert.match(script, /CreateToolhelp32Snapshot\(2, 0\)/);
    assert.match(script, /Process32FirstW/);
    assert.match(script, /GetProcessTimes/);
    assert.match(script, /OpenProcess\(0x1000, false, next\)/);
    assert.match(script, /'@\n\[Console\]::Error\.WriteLine\('BRIDGE_ANCESTRY_READY'\)\n\[Console\]::Out\.Write\(\[ClaudeProcessAncestry\]::ReadJson\(200,8\)\)$/);
    assert.doesNotMatch(script, /Get-CimInstance|Get-WmiObject|Win32_Process|CommandLine|GetEnvironmentVariable|ConvertTo-Json/);
    assert.deepEqual(options, PRODUCTION_INSPECTION);
  });

  it("does not execute a shell for invalid native process IDs", async () => {
    for (const parentPid of [0, -1, 1.5, NaN, Infinity, 0x100000000, "200", null]) {
      assert.deepEqual(await readProcessAncestry({ platform: "win32", parentPid, run: async () => assert.fail("Invalid PID reached execution") }), []);
    }
  });

  it("rejects malformed, excessive, reordered, replaced, or unprojected native responses", async () => {
    const invalid = ["invalid JSON", "{}", JSON.stringify([...rows, ...rows]),
      JSON.stringify([{ ...rows[0], commandLine: "unexpected" }]),
      JSON.stringify([{ ...rows[0], pid: 201 }]),
      JSON.stringify([{ ...rows[0], parentPid: -1 }]),
      JSON.stringify([{ ...rows[0], processStart: "1e17" }]),
      JSON.stringify([{ ...rows[0], processStart: 133100000000000000 }]),
      JSON.stringify([rows[0], { ...rows[1], pid: 99 }]),
      JSON.stringify([rows[0], { ...rows[1], processStart: "134000000000000000" }]),
    ];
    for (const stdout of invalid) {
      await assert.rejects(readProcessAncestry({ platform: "win32", parentPid: 200, maxDepth: 2, run: async () => ({ stdout }) }));
    }
    await assert.rejects(readProcessAncestry({ platform: "win32", parentPid: 200, maxDepth: 1, run: async () => ({ stdout: JSON.stringify(rows) }) }));
  });

  it("propagates native failures and preserves an empty inaccessible ancestry", async () => {
    const unavailable = new Error("Native snapshot unavailable");
    await assert.rejects(readProcessAncestry({ platform: "win32", parentPid: 200, run: async () => { throw unavailable; } }), (error) => error === unavailable);
    assert.deepEqual(await readProcessAncestry({ platform: "win32", parentPid: 200, run: async () => ({ stdout: "[]" }) }), []);
  });

  it("coalesces concurrent ancestry reads without caching completed process identities", async () => {
    let calls = 0;
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const replaced = [{ ...rows[0], processStart: "133200000000000000" }, rows[1]];
    const run = async () => {
      calls++;
      return calls === 1 ? pending : { stdout: JSON.stringify(replaced) };
    };
    const options = { platform: "win32", parentPid: 200, run };
    const first = readProcessAncestry(options);
    const second = readProcessAncestry({ ...options, maxDepth: 100 });
    const third = readProcessAncestry(options);
    const count = calls;
    finish({ stdout: JSON.stringify(rows) });
    const results = await Promise.all([first, second, third]);
    assert.equal(count, 1, "Concurrent callers must share one native inspector");
    for (const result of results) assert.deepEqual(result, rows);
    results[0][0].processStart = "modified";
    assert.equal(results[1][0].processStart, rows[0].processStart);
    assert.deepEqual(await readProcessAncestry(options), replaced);
    assert.equal(calls, 2, "A later read must inspect current OS identity again");
  });

  it("separates in-flight reads by process, depth and inspector implementation", async () => {
    let calls = 0;
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const run = async () => { calls++; await pending; return { stdout: "[]" }; };
    const separate = async (...args) => run(...args);
    const reads = [
      readProcessAncestry({ platform: "win32", parentPid: 200, run }),
      readProcessAncestry({ platform: "win32", parentPid: 201, run }),
      readProcessAncestry({ platform: "win32", parentPid: 200, maxDepth: 1, run }),
      readProcessAncestry({ platform: "win32", parentPid: 200, run: separate }),
    ];
    const count = calls;
    finish();
    await Promise.all(reads);
    assert.equal(count, 4);
  });

  it("shares a pending refusal but retries failed inspections on the next call", async () => {
    let calls = 0;
    let refuse;
    const pending = new Promise((_resolve, reject) => { refuse = reject; });
    const timeout = Object.assign(new Error("Timed out"), { code: "ETIMEDOUT", phase: "inspection" });
    const run = async () => { calls++; return calls === 1 ? pending : { stdout: JSON.stringify(rows) }; };
    const options = { platform: "win32", parentPid: 200, run };
    const outcomes = Promise.allSettled([readProcessAncestry(options), readProcessAncestry(options)]);
    refuse(timeout);
    for (const result of await outcomes) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason, timeout);
    }
    assert.equal(calls, 1);
    assert.deepEqual(await readProcessAncestry(options), rows);
    assert.equal(calls, 2);
  });

  it("matches the live OS parent and stable FILETIME identity within the production deadlines on a cold Windows host", { skip: process.platform !== "win32", timeout: 70000 }, async (t) => {
    const timings = [];
    const runProduction = async (command, args, options) => {
      assert.deepEqual(options, PRODUCTION_INSPECTION);
      const result = await runProcessInspector(command, args, options);
      timings.push(`ready=${result.readyAfterMs}ms read=${result.elapsedMs - result.readyAfterMs}ms`);
      return result;
    };
    const direct = await readProcessAncestry({ parentPid: process.pid, maxDepth: 1, run: runProduction });
    const full = await readProcessAncestry({ parentPid: process.pid, run: runProduction });
    assert.equal(direct.length, 1);
    assert.ok(full.length > 0 && full.length <= 8);
    assert.deepEqual(full[0], direct[0]);
    assert.equal(direct[0].pid, process.pid);
    assert.equal(direct[0].parentPid, process.ppid);
    assert.match(direct[0].processStart, /^[1-9]\d{16,18}$/);
    t.diagnostic(`Native snapshot durations: direct ${timings[0]}, full ${timings[1]}`);
  });
});

describe("process inspector deadlines", () => {
  const MARKER = "INSPECTOR_TEST_READY";
  const node = (source) => [process.execPath, ["-e", source]];
  const running = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  };
  const rejection = (promise) => promise.then(() => assert.fail("The inspector should have been refused"), (error) => error);

  it("starts the read deadline when the helper reports ready, so a slow start is not reported as a slow read", async () => {
    const [command, args] = node(`setTimeout(() => { process.stderr.write("${MARKER}\\n"); process.stdout.write("[]"); }, 2500)`);
    const result = await runProcessInspector(command, args, { timeout: 2000, startupTimeout: 30000, readyMarker: MARKER, maxBuffer: 16384 });
    assert.equal(result.stdout, "[]");
    assert.ok(result.readyAfterMs >= 2400 && result.elapsedMs > 2000, JSON.stringify(result));
  });

  it("fails closed and stops the helper when it does not report ready in time", async () => {
    const [command, args] = node("setTimeout(() => {}, 60000)");
    const error = await rejection(runProcessInspector(command, args, { timeout: 5000, startupTimeout: 500, readyMarker: MARKER }));
    assert.equal(error.code, "ETIMEDOUT");
    assert.equal(error.phase, "startup");
    assert.equal(error.readyAfterMs, null);
    assert.equal(running(error.pid), false, "The timeout must await helper termination before returning");
  });

  it("fails closed and stops the helper when the read outlives its deadline after ready", async () => {
    const [command, args] = node(`process.stderr.write("${MARKER}\\n"); setTimeout(() => {}, 60000)`);
    const error = await rejection(runProcessInspector(command, args, { timeout: 500, startupTimeout: 30000, readyMarker: MARKER }));
    assert.equal(error.code, "ETIMEDOUT");
    assert.equal(error.phase, "inspection");
    assert.notEqual(error.readyAfterMs, null);
    assert.equal(running(error.pid), false, "The timeout must await helper termination before returning");
  });

  it("reports exits, missing programs and oversized output the way execFile does", async () => {
    const [command, exitArgs] = node("process.exit(3)");
    const exit = await rejection(runProcessInspector(command, exitArgs, { timeout: 30000, maxBuffer: 16384 }));
    assert.equal(exit.code, 3);
    assert.equal(exit.signal, null);
    const missing = await rejection(runProcessInspector(path.join(os.tmpdir(), "missing-process-inspector.exe"), [], { timeout: 30000 }));
    assert.equal(missing.code, "ENOENT");
    const [, noisyArgs] = node(`process.stdout.write("x".repeat(20000)); setTimeout(() => {}, 60000)`);
    const noisy = await rejection(runProcessInspector(command, noisyArgs, { timeout: 30000, maxBuffer: 16384 }));
    assert.equal(noisy.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    assert.equal(running(noisy.pid), false, "An output overflow must await helper termination before returning");
  });
});
