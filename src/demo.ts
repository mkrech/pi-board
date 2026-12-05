// Demo-Modus: simulierte pi-Sessions und Commands, damit man das Board ohne Tokens ausprobieren kann.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLED_WORKFLOWS, RunManager } from "./board/manager.ts";
import type { Executors, LlmSession, LlmSessionOptions, RunState } from "./engine/types.ts";

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

const rand = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

const FILES = ["src/middleware/rateLimit.ts", "src/routes/auth.ts", "src/lib/redis.ts", "test/rateLimit.test.ts", "src/config.ts"];

function answerFor(prompt: string, nodeId: string): string {
  if (prompt.includes("## Routing")) {
    const approve = Math.random() < 0.65;
    return approve
      ? `Die Änderungen decken den Plan ab, Tests sind vorhanden.\n\n{"outcome": "succeeded", "preferred_next_label": "Approve"}`
      : `Zwei Punkte fehlen noch: Header Retry-After und ein Test für den Grenzfall.\n\n{"outcome": "succeeded", "preferred_next_label": "Changes", "context_updates": {"review_notes": "Retry-After-Header fehlt; Test für Limit exakt erreicht fehlt"}}`;
  }
  if (nodeId === "plan") {
    return "1. Middleware rateLimit in src/middleware anlegen\n2. Limits pro IP und pro User, Werte aus der Konfiguration\n3. Redis als Speicher, In-Memory-Fallback für Tests\n4. Tests für Grenzwerte und 429-Antwort\n\nOffene Frage: Soll das Limit pro Route konfigurierbar sein?";
  }
  if (nodeId === "diagnose") {
    return "Ursache: parseConfig verliert verschachtelte Werte, weil Object.assign nur flach kopiert. Reproduktion: test/config.nested.test.ts schlägt fehl. Plan: deepMerge verwenden.";
  }
  return "Erledigt. Änderungen sind im Worktree, die Tests laufen lokal grün.";
}

class DemoSession implements LlmSession {
  private readonly options: LlmSessionOptions;
  private abortController = new AbortController();
  private tokens = 0;
  private cost = 0;

  constructor(options: LlmSessionOptions) {
    this.options = options;
  }

  async prompt(text: string) {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const log = this.options.onLog;
    const steps = this.options.kind === "agent" ? rand(2, 4) : 0;
    log({ kind: "text", text: "" });
    const intro = this.options.kind === "agent" ? "Ich schaue mir zuerst den bestehenden Code an und setze dann die Aufgabe um." : "Ich fasse den Plan zusammen.";
    for (const word of intro.split(" ")) {
      if (signal.aborted) return { text: "", aborted: true };
      log({ kind: "text", text: `${word} `, append: true });
      await sleep(rand(20, 70), signal);
    }
    for (let i = 0; i < steps; i++) {
      if (signal.aborted) return { text: "", aborted: true };
      const file = FILES[rand(0, FILES.length - 1)]!;
      const tool = ["read", "edit", "bash"][i % 3]!;
      log({ kind: "tool", text: tool === "bash" ? "bash  npm test -- rateLimit" : `${tool}  ${file}` });
      await sleep(rand(500, 1500), signal);
      log({ kind: "tool_end", text: tool === "bash" ? `✓ ${rand(6, 20)} passed` : tool === "edit" ? `✓ +${rand(4, 40)} -${rand(0, 8)}` : "✓" });
      this.tokens += rand(3000, 9000);
      this.cost += 0.01 * rand(1, 6);
      this.options.onStats({ tokens: this.tokens, cost: this.cost });
    }
    const answer = answerFor(text, this.options.nodeId);
    log({ kind: "text", text: "" });
    for (const word of answer.split(/(?<= )/)) {
      if (signal.aborted) return { text: "", aborted: true };
      log({ kind: "text", text: word, append: true });
      await sleep(rand(15, 45), signal);
    }
    this.tokens += rand(800, 2500);
    this.cost += 0.01;
    this.options.onStats({ tokens: this.tokens, cost: this.cost });
    return { text: answer, aborted: false };
  }

  async steer(text: string) {
    this.options.onLog({ kind: "info", text: `(Demo) Steer angekommen: ${text}` });
  }

  async followUp(text: string) {
    this.options.onLog({ kind: "info", text: `(Demo) Follow-up vorgemerkt: ${text}` });
  }

  async abort() {
    this.abortController.abort();
  }

  async close() {}
}

function demoExecutors(run: RunState): Executors {
  let commandRuns = 0;
  return {
    async openSession(options) {
      await sleep(300);
      return new DemoSession({ ...options, model: options.model ?? "claude-sonnet-4-5" });
    },
    async runCommand(options) {
      commandRuns++;
      const fail = commandRuns === 1 && Math.random() < 0.6;
      const lines = [
        "> npm test",
        "",
        "  rateLimit",
        "    ✓ lässt Requests unter dem Limit durch",
        fail ? "    ✗ antwortet mit 429 über dem Limit" : "    ✓ antwortet mit 429 über dem Limit",
        fail ? "      Expected status 429, received 200" : "    ✓ setzt Retry-After",
        "",
        fail ? "  1 failing, 11 passing" : "  12 passing",
      ];
      let output = "";
      for (const line of lines) {
        if (options.signal.aborted) break;
        output += `${line}\n`;
        options.onOutput(`${line}\n`);
        await sleep(rand(150, 400), options.signal);
      }
      return { exitCode: fail ? 1 : 0, output, timedOut: false };
    },
    async checkpoint() {
      const d = run.diff ?? { files: 0, added: 0, removed: 0 };
      run.diff = { files: d.files + rand(0, 2), added: d.added + rand(10, 120), removed: d.removed + rand(0, 30) };
      return true;
    },
  };
}

const SEED: { workflow: string; title: string; repo: string; delay: number }[] = [
  { workflow: "feature.fabro", title: "Add rate limiting to auth endpoints", repo: "api-server", delay: 0 },
  { workflow: "quick.fabro", title: "Add --verbose flag to run command", repo: "cli-tools", delay: 700 },
  { workflow: "bugfix.fabro", title: "Fix config parsing for nested values", repo: "cli-tools", delay: 1400 },
  { workflow: "feature.fabro", title: "Migrate to React Router v7", repo: "web-dashboard", delay: 2100 },
  { workflow: "quick.fabro", title: "Export utility type helpers", repo: "shared-types", delay: 2800 },
];

export function createDemoManager(): RunManager {
  const repo = mkdtempSync(join(tmpdir(), "pi-board-demo-"));
  const manager = new RunManager({ repo, noGit: true, executors: demoExecutors });
  for (const seed of SEED) {
    setTimeout(() => {
      void manager.createRun(join(BUNDLED_WORKFLOWS, seed.workflow), seed.title, { task: seed.title }).then((state) => {
        state.repoName = seed.repo;
      });
    }, seed.delay);
  }
  return manager;
}
