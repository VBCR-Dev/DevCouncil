#!/usr/bin/env node
/**
 * Fail-closed wrapper for cross-repo consumer compatibility tests (`cargo test`
 * and `go test -v`).
 *
 * Filtered `cargo test` and `go test -run` commands exit 0 when zero tests
 * match or when an unrelated test masks a missing entrypoint. This runner
 * streams the child's stdout/stderr, parses the executed test results, and
 * exits non-zero unless every `--require <test-name>` entrypoint explicitly
 * executed and passed (`ok` for cargo libtest, `--- PASS:` for `go test -v`).
 *
 * Usage:
 *   node scripts/run-consumer-compat.mjs \
 *     --runner <cargo|go> \
 *     --require <test-name> [--require <test-name> ...] \
 *     -- <command> [args...]
 *
 * Exit codes:
 *   0 - child exited 0 and every required test reported pass
 *   1 - child failed or one or more required tests did not pass
 *   2 - invalid invocation or child could not be spawned / ended by signal
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

/**
 * Parse CLI arguments into `{ runner, required, command }` or `{ error }`.
 *
 * @param {string[]} argv
 * @returns {{ runner: "cargo" | "go", required: string[], command: string[] } | { error: string }}
 */
export function parseArgs(argv) {
  const sep = argv.indexOf("--");
  if (sep === -1) {
    return { error: "missing `--` separator before test command" };
  }
  const flags = argv.slice(0, sep);
  const command = argv.slice(sep + 1);
  if (command.length === 0) {
    return { error: "missing test command after `--`" };
  }

  let runner = "";
  const required = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--runner") {
      if (i + 1 >= flags.length) return { error: "--runner requires a value (`cargo` or `go`)" };
      runner = flags[++i];
    } else if (flag === "--require") {
      if (i + 1 >= flags.length) return { error: "--require requires a test name" };
      const name = flags[++i].trim();
      if (!name) return { error: "--require test name must not be empty" };
      required.push(name);
    } else {
      return { error: `unknown flag: ${flag}` };
    }
  }

  if (runner !== "cargo" && runner !== "go") {
    return { error: `--runner must be "cargo" or "go", got ${JSON.stringify(runner)}` };
  }
  if (required.length === 0) {
    return { error: "at least one --require <test-name> must be specified" };
  }

  return { runner, required, command };
}

/**
 * Extract the exact names of tests that executed and passed.
 *
 * @param {"cargo" | "go"} runner
 * @param {string} output
 * @returns {Set<string>}
 */
export function passedTests(runner, output) {
  const passed = new Set();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_ESCAPE, "").trim();
    if (runner === "cargo") {
      const match = /^test (\S+) \.\.\. ok$/.exec(line);
      if (match) passed.add(match[1]);
    } else if (runner === "go") {
      const match = /^--- PASS: (\S+) \([^)]+\)$/.exec(line);
      if (match) passed.add(match[1]);
    }
  }
  return passed;
}

/**
 * Evaluate a completed test run against the required entrypoints.
 *
 * @param {{ runner: "cargo" | "go", required: string[], status: number | null, output: string }} run
 * @returns {{ code: number, message: string, missing: string[], passed: string[] }}
 */
export function judge(run) {
  if (run.runner !== "cargo" && run.runner !== "go") {
    return {
      code: 2,
      message: `FAIL: unsupported runner ${JSON.stringify(run.runner)}`,
      missing: [...run.required],
      passed: [],
    };
  }
  if (!Array.isArray(run.required) || run.required.length === 0) {
    return {
      code: 1,
      message: "FAIL: no required compatibility entrypoints were specified",
      missing: [],
      passed: [],
    };
  }
  const passedSet = passedTests(run.runner, run.output);
  const passed = run.required.filter((name) => passedSet.has(name));
  const missing = run.required.filter((name) => !passedSet.has(name));

  if (run.status !== 0) {
    return {
      code: 1,
      message: `FAIL: ${run.runner} test command exited ${run.status ?? "by signal"}`,
      missing,
      passed,
    };
  }
  if (missing.length > 0) {
    return {
      code: 1,
      message:
        `FAIL: ${run.runner} test exited 0 but did not execute and pass required entrypoint(s): ` +
        `${missing.join(", ")}`,
      missing,
      passed,
    };
  }
  return {
    code: 0,
    message: `OK: verified ${passed.length} required ${run.runner} compatibility entrypoint(s): ${passed.join(", ")}`,
    missing: [],
    passed,
  };
}

/**
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(`run-consumer-compat: ${parsed.error}`);
    return 2;
  }

  const [cmd, ...args] = parsed.command;
  return await new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.on("error", (error) => {
      console.error(`run-consumer-compat: could not run ${cmd}: ${error.message}`);
      resolve(2);
    });
    child.on("close", (status, signal) => {
      if (signal) {
        console.error(`run-consumer-compat: ${cmd} was ended by signal ${signal}`);
        resolve(2);
        return;
      }
      const verdict = judge({
        runner: parsed.runner,
        required: parsed.required,
        status,
        output,
      });
      (verdict.code === 0 ? console.log : console.error)(verdict.message);
      resolve(verdict.code);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
