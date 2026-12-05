// create-plan: der Prüfknoten check_plan mit echtem git, und der Ablauf im Runner.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { WorkflowRunner, failLine } from "../src/engine/runner.ts";
import { statusLine } from "../src/tui/cards.ts";
import { createRunState } from "../src/engine/state.ts";
import type { Executors } from "../src/engine/types.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";
import { render, shellQuote } from "../src/workflow/template.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const WF_PATH = join(BUNDLED_WORKFLOWS, "create-plan.fabro");
const { workflow, diagnostics } = loadWorkflowFile(WF_PATH);

/** Repo mit committeter Spec und einem Run-Worktree, in dem `files` geändert und committet werden */
function runWith(files: Record<string, string>, baseFiles: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-plan-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(join(repo, ".scratch", "rechner"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".scratch", "rechner", "spec.md"), "# Spec\n");
  writeFileSync(join(repo, "app.py"), "print(1)\n");
  for (const [name, text] of Object.entries(baseFiles)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(root, "app-run");
  git(repo, "worktree", "add", "-q", "-b", "run/p", wt, "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, name)), { recursive: true });
    writeFileSync(join(wt, name), text);
  }
  if (Object.keys(files).length > 0) {
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "plan");
  }
  return wt;
}

async function checkPlan(wt: string, spec: string, node = "check_plan") {
  const script = render(str(workflow!.nodes.get(node)!.attrs, "script")!, { goal: "", inputs: { spec, task: "x" }, vars: {} }, shellQuote);
  return runShell({ cwd: wt, script, language: "shell", env: { PI_BOARD_BASE_BRANCH: "main" }, signal: new AbortController().signal, onOutput: () => {} });
}

describe("create-plan", () => {
  it("ist ohne Fehler und Warnungen gültig und fragt nach spec", () => {
    assert.deepEqual(diagnostics, []);
    assert.match(str(workflow!.attrs, "goal")!, /inputs\.spec/);
  });

  it("check_plan: grün mit plan.md neben der Spec und neu angelegten Checks (Spec als Datei oder Ordner)", async () => {
    const files = {
      ".scratch/rechner/plan.md": "# Plan\n1. ...\n",
      "GLOSSARY.md": "# G\n",
      "docs/adr/0001-x.md": "# ADR\n",
      ".board/check.sh": "echo check\n",
      ".board/build.sh": "echo build\n",
      ".board/lint.sh": "echo lint\n",
    };
    const r1 = await checkPlan(runWith(files), ".scratch/rechner/spec.md");
    assert.equal(r1.exitCode, 0, r1.output);
    assert.match(r1.output, /OK: \.scratch\/rechner\/plan\.md/);
    const r2 = await checkPlan(runWith(files), ".scratch/rechner/");
    assert.equal(r2.exitCode, 0, r2.output);
  });

  it("check_spec: grün mit vorhandener Spec, rot mit Vorschlag bei falschem Pfad", async () => {
    const wt = runWith({});
    const ok = await checkPlan(wt, ".scratch/rechner/spec.md", "check_spec");
    assert.equal(ok.exitCode, 0, ok.output);
    const dir = await checkPlan(wt, ".scratch/rechner", "check_spec");
    assert.equal(dir.exitCode, 0, dir.output);
    const bad = await checkPlan(wt, "spec.md", "check_spec");
    assert.equal(bad.exitCode, 1);
    assert.match(bad.output, /FAIL: Spec nicht gefunden: spec\.md[\s\S]*Meintest du:\n\.scratch\/rechner\/spec\.md/);
  });

  it("Runner: falscher Spec-Pfad beendet den Run sofort, ohne den Agenten zu starten", async () => {
    const state = createRunState({
      id: "c2", title: "x", workflow: workflow!, workflowPath: WF_PATH, repo: "", repoName: "", worktree: "/tmp/c", branch: "run/c2", baseBranch: "main",
      inputs: { task: "x", spec: "spec.md" },
    });
    let sessions = 0;
    const executors: Executors = {
      async openSession() {
        sessions++;
        throw new Error("darf nicht starten");
      },
      async runCommand(options) {
        options.onOutput("FAIL: Spec nicht gefunden: spec.md");
        return { exitCode: 1, output: "FAIL: Spec nicht gefunden: spec.md", timedOut: false };
      },
    };
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "check_spec"]);
    assert.equal(sessions, 0);
    // Die FAIL-Zeile steht im Fehler und auf der Karte, nicht nur "exit 1"
    assert.match(final.error ?? "", /exit 1: Spec nicht gefunden: spec\.md/);
    assert.equal(final.history.at(-1)?.summary, "Spec nicht gefunden: spec.md");
    assert.match(statusLine(final, Date.now()), /✗ Spec nicht gefunden: spec\.md/);
  });

  it("failLine: erste FAIL-, ERROR- oder Fehler-Zeile ohne Präfix", () => {
    assert.equal(failLine("ok\nFAIL: a fehlt\nFAIL: b"), "a fehlt");
    assert.equal(failLine("  ERROR: kaputt"), "kaputt");
    assert.equal(failLine("Fehler: Keine Tests gefunden"), "Keine Tests gefunden");
    assert.equal(failLine("FAILED (failures=1)\nexit 1"), undefined, "unittest-Zusammenfassung zählt nicht");
    assert.equal(failLine("FAIL:"), undefined);
  });

  it("check_plan: rot ohne plan.md und ohne check.sh", async () => {
    const r = await checkPlan(runWith({}), ".scratch/rechner/spec.md");
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: keine plan\.md angelegt oder geändert/);
    assert.match(r.output, /FAIL: \.board\/check\.sh fehlt/);
    assert.match(r.output, /FAIL: \.board\/build\.sh fehlt/);
  });

  it("check_plan: rot, wenn build.sh oder lint.sh auf dem jetzigen Stand rot sind", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/rechner/plan.md": "# Plan\n", ".board/check.sh": "echo check\n", ".board/build.sh": "echo build\n", ".board/lint.sh": "exit 1\n" }),
      ".scratch/rechner/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: \.board\/lint\.sh ist auf dem aktuellen Stand rot/);
    assert.doesNotMatch(r.output, /build\.sh ist/);
  });

  it("check_plan: check.sh läuft mit PI_BOARD_ALLOW_NO_TESTS=1", async () => {
    const check = 'if [ "$PI_BOARD_ALLOW_NO_TESTS" = 1 ]; then exit 0; fi; exit 1\n';
    const r = await checkPlan(runWith({ ".scratch/rechner/plan.md": "# Plan\n", ".board/check.sh": check, ".board/build.sh": "true\n" }), ".scratch/rechner/spec.md");
    assert.equal(r.exitCode, 0, r.output);
  });

  it("check_plan: grün mit vorhandener, unveränderter check.sh", async () => {
    const r = await checkPlan(runWith({ ".scratch/rechner/plan.md": "# Plan\n" }, { ".board/check.sh": "echo alt\n", ".board/build.sh": "echo build\n" }), ".scratch/rechner/spec.md");
    assert.equal(r.exitCode, 0, r.output);
  });

  it("check_plan: rot, wenn eine vorhandene check.sh geändert wird", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/rechner/plan.md": "# Plan\n", ".board/check.sh": "echo neu\n" }, { ".board/check.sh": "echo alt\n", ".board/build.sh": "echo build\n" }),
      ".scratch/rechner/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: \.board\/check\.sh gab es schon/);
  });

  it("check_plan: rot, wenn der Plan-Run Code ändert", async () => {
    const r = await checkPlan(runWith({ ".scratch/rechner/plan.md": "# Plan\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n", "app.py": "print(2)\n" }), ".scratch/rechner/spec.md");
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /darf nur plan\.md[\s\S]*app\.py/);
  });

  it("Runner: write_plan bekommt den Spec-Pfad, nach rotem check_plan überarbeitet er in derselben Session", async () => {
    const state = createRunState({
      id: "c1", title: "Rechner", workflow: workflow!, workflowPath: WF_PATH, repo: "", repoName: "", worktree: "/tmp/c", branch: "run/c1", baseBranch: "main",
      inputs: { task: "Rechner", spec: ".scratch/rechner/spec.md" },
    });
    const prompts: { node: string; text: string }[] = [];
    let sessions = 0;
    let checks = 0;
    const executors: Executors = {
      async openSession() {
        sessions++;
        return {
          sessionFile: "/tmp/s.jsonl",
          resumed: false,
          async prompt(text) {
            prompts.push({ node: state.currentNode ?? "", text });
            return { text: ".scratch/rechner/plan.md", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      async runCommand(options) {
        if (options.script.includes("Spec nicht gefunden")) return { exitCode: 0, output: "OK: Spec", timedOut: false };
        checks++;
        const exitCode = checks === 1 ? 1 : 0;
        const output = exitCode ? "FAIL: .scratch/rechner/plan.md fehlt oder ist leer" : "OK";
        options.onOutput(output);
        return { exitCode, output, timedOut: false };
      },
      async checkpoint() {
        return true;
      },
    };
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "check_spec", "write_plan", "check_plan", "write_plan", "check_plan", "exit"]);
    assert.equal(sessions, 1, "beide Durchgänge im Thread plan");
    assert.match(prompts[0]!.text, /Ziel: Umsetzungsplan für die Spec \.scratch\/rechner\/spec\.md/);
    assert.match(prompts[1]!.text, /Neu seit deiner letzten Stage[\s\S]*FAIL: \.scratch\/rechner\/plan\.md fehlt/);
  });

  it("check_plan: rot bei mehreren plan.md", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/rechner/plan.md": "# A\n", ".scratch/anders/plan.md": "# B\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n" }),
      ".scratch/rechner/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: mehrere plan\.md geändert/);
  });
});

describe("create-plan-from-task", () => {
  const path = join(BUNDLED_WORKFLOWS, "create-plan-from-task.fabro");
  const loaded = loadWorkflowFile(path);

  it("ist gültig, braucht nur die Aufgabe und teilt Prompt und Prüfskript mit create-plan", () => {
    assert.deepEqual(loaded.diagnostics, []);
    const placeholders = [...(str(loaded.workflow!.attrs, "goal") ?? "").matchAll(/\{\{\s*inputs\.(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(placeholders, ["task"]);
    assert.equal(str(loaded.workflow!.nodes.get("write_plan")!.attrs, "prompt"), str(workflow!.nodes.get("write_plan")!.attrs, "prompt"));
    assert.equal(str(loaded.workflow!.nodes.get("check_plan")!.attrs, "script"), str(workflow!.nodes.get("check_plan")!.attrs, "script"));
  });

  it("check_plan: grün mit neuer .scratch/<kurzname>/plan.md", async () => {
    const r = await checkPlan(runWith({ ".scratch/cli-calculator/plan.md": "# Plan\n## Aufgabe\n…\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n" }), "");
    assert.equal(r.exitCode, 0, r.output);
    assert.match(r.output, /OK: \.scratch\/cli-calculator\/plan\.md/);
  });

  it("Runner: der Prompt bekommt die Beschreibung als Ziel", async () => {
    const state = createRunState({
      id: "t1", title: "CLI-Rechner in Python, vier Grundrechenarten", workflow: loaded.workflow!, workflowPath: path, repo: "", repoName: "", worktree: "/tmp/t", branch: "run/t1", baseBranch: "main",
      inputs: { task: "CLI-Rechner in Python, vier Grundrechenarten" },
    });
    const prompts: string[] = [];
    const executors: Executors = {
      async openSession() {
        return {
          async prompt(text) {
            prompts.push(text);
            return { text: ".scratch/cli-rechner/plan.md", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      async runCommand() {
        return { exitCode: 0, output: "OK", timedOut: false };
      },
    };
    const final = await new WorkflowRunner(loaded.workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "write_plan", "check_plan", "exit"]);
    assert.match(prompts[0]!, /Ziel: Umsetzungsplan für: CLI-Rechner in Python, vier Grundrechenarten/);
    assert.match(prompts[0]!, /freie Beschreibung[\s\S]*\.scratch\/<kurzname>\/plan\.md/);
  });
});
