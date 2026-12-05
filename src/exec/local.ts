// Echte Executors: pi über RPC, Shell-Kommandos im Worktree, Checkpoints per git.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CommandOptions, CommandResult, Executors } from "../engine/types.ts";
import { commitAll, headCommit, tagHead } from "./git.ts";
import { PiSession } from "./pi-rpc.ts";

const MAX_OUTPUT = 200_000;

export function runShell(options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [cmd, args] = options.language === "python" ? ["python3", ["-c", options.script]] : ["/bin/sh", ["-c", options.script]];
    const child = spawn(cmd, args, { cwd: options.cwd, env: { ...process.env, ...options.env, PI_BOARD: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const onData = (d: Buffer) => {
      const text = d.toString();
      output = (output + text).slice(-MAX_OUTPUT);
      options.onOutput(text);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, options.timeoutMs)
      : undefined;
    const onAbort = () => child.kill("SIGTERM");
    options.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      output += `\n${err.message}`;
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, output, timedOut });
    });
  });
}

export interface LocalExecutorOptions {
  /** Verzeichnis für pi-Sessions dieses Runs */
  sessionDir: string;
  piCommand?: string;
}

export function createLocalExecutors(options: LocalExecutorOptions): Executors {
  return {
    async openSession(sessionOptions) {
      const dir = join(options.sessionDir, sessionOptions.runId);
      mkdirSync(dir, { recursive: true });
      return PiSession.open(sessionOptions, dir, options.piCommand);
    },
    runCommand: runShell,
    checkpoint: (cwd, message) => commitAll(cwd, message),
    tag: (cwd, name, message) => tagHead(cwd, name, message),
    head: (cwd) => headCommit(cwd),
  };
}
