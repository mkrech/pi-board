import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { CommandOptions, Executors, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { columnFor } from "../src/board/columns.ts";

interface Script {
  /** Antworten pro Knoten-ID, der Reihe nach */
  llm?: Record<string, string[]>;
  /** Exit-Codes pro Script-Text, der Reihe nach */
  commands?: Record<string, number[]>;
  /** Knoten, deren Prompt hängt, bis abgebrochen wird (zum Unterbrechen mitten in einer Stage) */
  hang?: string[];
}

interface Recorder {
  prompts: { nodeId: string; text: string; options: LlmSessionOptions }[];
  sessionsOpened: string[];
  sessionsClosed: number;
  commands: string[];
  envs: (Record<string, string> | undefined)[];
  checkpoints: string[];
}

/** Mock-Executors; currentNode liefert den Knoten, der gerade läuft (Thread-Sessions bedienen mehrere) */
function mockExecutors(
  script: Script,
  currentNode: () => string,
  opts: { resumable?: boolean } = {},
): { executors: Executors; rec: Recorder } {
  const rec: Recorder = { prompts: [], sessionsOpened: [], sessionsClosed: 0, commands: [], envs: [], checkpoints: [] };
  const llm = Object.fromEntries(Object.entries(script.llm ?? {}).map(([k, v]) => [k, [...v]]));
  const cmds = Object.fromEntries(Object.entries(script.commands ?? {}).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession(options) {
      rec.sessionsOpened.push(options.nodeId);
      const resumed = options.resumeSessionFile !== undefined && opts.resumable === true;
      let release: (() => void) | undefined;
      return {
        sessionFile: resumed ? options.resumeSessionFile! : `/tmp/sessions/${options.nodeId}-${rec.sessionsOpened.length}.jsonl`,
        resumed,
        async prompt(text) {
          const nodeId = currentNode() || options.nodeId;
          rec.prompts.push({ nodeId, text, options });
          if (script.hang?.includes(nodeId)) {
            await new Promise<void>((resolve) => (release = resolve));
            return { text: "", aborted: true };
          }
          const answers = llm[nodeId];
          const answer = answers && answers.length > 0 ? answers.shift()! : "ok";
          options.onStats({ tokens: 100, cost: 0.01 });
          return { text: answer, aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          release?.();
        },
        async close() {
          rec.sessionsClosed++;
        },
      };
    },
    async runCommand(options: CommandOptions) {
      rec.commands.push(options.script);
      rec.envs.push(options.env);
      const codes = cmds[options.script];
      const exitCode = codes && codes.length > 0 ? codes.shift()! : 0;
      options.onOutput(`output of ${options.script}\n`);
      return { exitCode, output: `output of ${options.script}\nexit ${exitCode}`, timedOut: false };
    },
    async checkpoint(_cwd, message) {
      rec.checkpoints.push(message);
      return true;
    },
  };
  return { executors, rec };
}

function setup(source: string, script: Script, inputs: Record<string, string> = {}) {
  const { workflow, diagnostics } = loadWorkflowSource(source);
  assert.ok(workflow);
  assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  const state: RunState = createRunState({
    id: "r1",
    title: "Test-Aufgabe",
    workflow,
    workflowPath: "/tmp/wf.fabro",
    repo: "/tmp/repo",
    repoName: "repo",
    worktree: "/tmp/repo-run-r1",
    branch: "run/r1",
    baseBranch: "main",
    inputs,
  });
  const { executors, rec } = mockExecutors(script, () => state.currentNode ?? "");
  const runner = new WorkflowRunner(workflow, state, executors);
  return { runner, state, rec };
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout beim Warten");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const FEATURE = `
digraph Feature {
  graph [goal="{{ inputs.task }}", max_node_visits=4,
         model_stylesheet="* { model: claude-haiku-4-5; reasoning_effort: low; } .coding { model: claude-sonnet-4-5; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  plan    [label="Plan", shape=tab, prompt="Plan für: {{ goal }}"]
  approve [label="Plan annehmen?", shape=hexagon]
  subgraph cluster_impl {
    label = "Coding"
    node [thread_id="impl", fidelity="full"]
    implement [label="Implement", prompt="Setze den Plan um."]
    fix       [label="Fix", prompt="Behebe die Checks."]
  }
  checks [label="Checks", script="npm test"]
  review [label="Review", prompt="Review", output_schema="routing"]
  start -> plan -> approve
  approve -> implement [label="[A] Accept"]
  approve -> plan      [label="[R] Revise"]
  implement -> checks
  checks -> review [condition="outcome=succeeded"]
  checks -> fix
  fix -> checks
  review -> exit      [condition="outcome=succeeded"]
  review -> implement [label="Changes"]
}`;

describe("WorkflowRunner", () => {
  it("läuft den Feature-Workflow mit Gate, Fix-Schleife und Review durch", async () => {
    const { runner, state, rec } = setup(
      FEATURE,
      {
        llm: {
          plan: ["1. Middleware\n2. Tests"],
          review: ['Sieht gut aus. {"outcome": "succeeded"}'],
        },
        commands: { "npm test": [1, 0] },
      },
      { task: "Rate limiting" },
    );
    const done = runner.run();

    await waitFor(() => state.status === "waiting");
    assert.equal(state.currentNode, "approve");
    assert.equal(state.pending?.title, "Plan annehmen?");
    assert.deepEqual(state.pending?.options.map((o) => o.key), ["A", "R"]);
    assert.match(state.pending?.details ?? "", /Middleware/);
    runner.answer(state.pending!.id, { value: "[A] Accept", text: "Bitte mit Redis" });

    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      [
        "start:succeeded",
        "plan:succeeded",
        "approve:succeeded",
        "implement:succeeded",
        "checks:failed",
        "fix:succeeded",
        "checks:succeeded",
        "review:succeeded",
        "exit:succeeded",
      ],
    );
    assert.equal(final.goal, "Rate limiting");
    assert.equal(final.context["human.gate.text"], "Bitte mit Redis");
    assert.equal(final.context["human.gate.selected"], "A");
    assert.equal(final.verifyStarted, true);

    // implement und fix teilen sich eine Session (thread impl, fidelity full)
    assert.deepEqual(rec.sessionsOpened, ["plan", "implement", "review"]);
    const planPrompt = rec.prompts.find((p) => p.nodeId === "plan")!;
    assert.match(planPrompt.text, /Plan für: Rate limiting/);
    assert.equal(planPrompt.options.kind, "prompt");
    assert.equal(planPrompt.options.model, "claude-haiku-4-5");
    assert.equal(planPrompt.options.thinking, "low");
    const implementPrompt = rec.prompts.find((p) => p.nodeId === "implement")!;
    assert.equal(implementPrompt.options.model, "claude-sonnet-4-5", "Subgraph-Label wird zur Klasse .coding");
    assert.match(implementPrompt.text, /Bitte mit Redis/, "Notiz vom Gate landet in der Präambel");
    const fixPrompt = rec.prompts.find((p) => p.nodeId === "fix")!;
    assert.doesNotMatch(fixPrompt.text, /Kontext aus dem bisherigen Lauf/, "fidelity=full: keine Präambel im Thread");
    assert.match(fixPrompt.text, /Neu seit deiner letzten Stage[\s\S]*checks \(command\): failed – exit 1[\s\S]*output of npm test/);
    const reviewPrompt = rec.prompts.find((p) => p.nodeId === "review")!;
    assert.match(reviewPrompt.text, /## Routing/);
    assert.match(reviewPrompt.text, /Ausgabe von checks/);

    assert.deepEqual(rec.commands, ["npm test", "npm test"]);
    assert.ok(rec.checkpoints.some((c) => c.includes("implement")));
    assert.equal(final.stats.tokens, 300);
    assert.equal(rec.sessionsClosed, 3, "alle Sessions werden geschlossen");
  });

  it("geht bei Revise zurück zum Plan und bricht beim Besuchslimit ab", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    let finished = false;
    const done = runner.run().finally(() => (finished = true));
    while (!finished) {
      await waitFor(() => finished || state.status === "waiting");
      if (state.pending) runner.answer(state.pending.id, { value: "[R] Revise" });
    }
    const final = await done;
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /Graph-Limit 4/);
    assert.equal(final.visits.plan, 4);
  });

  it("folgt preferred_next_label aus dem Review", async () => {
    const { runner, state } = setup(
      FEATURE,
      // Bedingungen schlagen preferred_label (Fabro-Reihenfolge), daher outcome=failed + Label
      { llm: { review: ['{"outcome": "failed", "preferred_next_label": "Changes"}', '{"outcome": "succeeded"}'] } },
      { task: "x" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    runner.answer(state.pending!.id, { value: "[A] Accept" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    const ids = final.history.map((s) => s.nodeId);
    assert.deepEqual(ids.slice(-5), ["review", "implement", "checks", "review", "exit"]);
    assert.equal(final.visits.review, 2);
    assert.equal(final.visits.implement, 2);
  });

  it("Goal mit Kiro-Stylesheet: work mit Sonnet, Audit mit Opus", async () => {
    const source = readFileSync(join(BUNDLED_WORKFLOWS, "goal.fabro"), "utf8").replace(
      "max_node_visits=14",
      'max_node_visits=14, model_stylesheet="* { model: kiro/claude-sonnet-5-5; reasoning_effort: high; } #audit { model: kiro/claude-opus-5-5; }"',
    );
    const { workflow, diagnostics } = loadWorkflowSource(source, join(BUNDLED_WORKFLOWS, "goal.fabro"));
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "g2", title: "x", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/g", branch: "run/g2", baseBranch: "main", inputs: { task: "x" },
    });
    const { executors, rec } = mockExecutors({ llm: { audit: ['{"outcome": "succeeded", "preferred_next_label": "Done"}'] } }, () => state.currentNode ?? "");
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    const model = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options.model;
    assert.equal(model("work"), "kiro/claude-sonnet-5-5");
    assert.equal(model("audit"), "kiro/claude-opus-5-5");
    assert.equal(final.history.find((s) => s.nodeId === "audit")?.model, "kiro/claude-opus-5-5");
  });

  it("führt den mitgelieferten Goal-Workflow aus (Audit-Schleife, Verify ⇄ Fixup)", async () => {
    const source = readFileSync(join(BUNDLED_WORKFLOWS, "goal.fabro"), "utf8");
    const { workflow, diagnostics } = loadWorkflowSource(source, join(BUNDLED_WORKFLOWS, "goal.fabro"));
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "g1", title: "Taschenrechner mit Speicher", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/g", branch: "run/g1", baseBranch: "main",
      inputs: { task: "Taschenrechner mit Speicher" },
    });
    const verifyScript = String(workflow!.nodes.get("verify")!.attrs.script!.text);
    const { executors, rec } = mockExecutors(
      {
        llm: {
          audit: [
            'Speicher fehlt noch.\n{"outcome": "failed", "preferred_next_label": "Continue", "failure_reason": "MR fehlt", "context_updates": {"goal_status": "incomplete", "goal_remaining_work": "MR einbauen"}}',
            '{"outcome": "succeeded", "preferred_next_label": "Done", "context_updates": {"goal_status": "complete", "goal_remaining_work": ""}}',
          ],
        },
        commands: { [verifyScript]: [1, 0] },
      },
      () => state.currentNode ?? "",
    );
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      ["start:succeeded", "work:succeeded", "audit:failed", "work:succeeded", "audit:succeeded", "verify:failed", "fixup:succeeded", "verify:succeeded", "exit:succeeded"],
    );
    assert.equal(final.context.goal_status, "complete");
    // work läuft im Thread "goal" (eine Session), audit bei jedem Besuch in einer eigenen Session
    assert.equal(rec.sessionsOpened.filter((n) => n === "work").length, 1);
    assert.equal(rec.sessionsOpened.filter((n) => n === "audit").length, 2);
    const firstWork = rec.prompts.find((p) => p.nodeId === "work")!;
    assert.match(firstWork.text, /<goal>\nTaschenrechner mit Speicher\n<\/goal>/, "@prompts-Datei geladen, {{ goal }} ersetzt");
    const workPrompts = rec.prompts.filter((p) => p.nodeId === "work");
    const auditPrompts = rec.prompts.filter((p) => p.nodeId === "audit");
    assert.equal(workPrompts[1]!.options, workPrompts[0]!.options, "zweiter work-Durchgang in derselben Session");
    assert.notEqual(auditPrompts[0]!.options, workPrompts[0]!.options, "audit in eigener Session");
    assert.match(auditPrompts[0]!.text, /Kontext aus dem bisherigen Lauf[\s\S]*Letzte Antwort von work/, "Audit bekommt die Präambel");
    assert.match(auditPrompts[0]!.text, /## Routing/);
    // Das Audit-Feedback erreicht den zweiten work-Durchgang über den Delta-Block
    assert.match(workPrompts[1]!.text, /Neu seit deiner letzten Stage[\s\S]*audit \(agent\): failed[\s\S]*MR fehlt/);
    // fixup ist eine eigene Session und bekommt die Verify-Ausgabe über die Präambel
    const fixup = rec.prompts.find((p) => p.nodeId === "fixup")!;
    assert.match(fixup.text, /Ausgabe von verify/);
  });

  it("führt den Fabro-Port ImplementPlan aus (Lint-Schleife, zwei Simplify-Modelle, Verify ⇄ Fixup)", async () => {
    const wfPath = join(BUNDLED_WORKFLOWS, "implement-plan.fabro");
    const stylesheet =
      'model_stylesheet="* { model: kiro/claude-opus-4-8; } #implement { model: github-copilot/gpt-5.6-sol; } #simplify_sol { model: github-copilot/gpt-5.6-sol; }"';
    const source = readFileSync(wfPath, "utf8").replace("graph [goal=", `graph [${stylesheet}, goal=`);
    const { workflow, diagnostics } = loadWorkflowSource(source, wfPath);
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "f1", title: "Rechner", workflow: workflow!, workflowPath: wfPath, repo: "", repoName: "", worktree: "/tmp/f", branch: "run/f1", baseBranch: "main",
      inputs: { task: "Rechner", plan: ".scratch/rechner/spec.md" },
    });
    assert.equal(state.goal, "Implement and simplify the plan in .scratch/rechner/spec.md");
    const script = (id: string) => String(workflow!.nodes.get(id)!.attrs.script!.text);
    // Skripte kommen aus Dateien (Verhalten: test/scripts.test.ts, test/sync.test.ts)
    assert.equal(script("verify"), readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "implement-plan", "verify.sh"), "utf8"));
    const { executors, rec } = mockExecutors(
      { commands: { [script("preflight_lint")]: [1, 0], [script("verify")]: [1, 0] } },
      () => state.currentNode ?? "",
    );
    // Spalte je Knoten, solange er läuft (phase="plan" hält die Vorprüfungen in Working)
    const columns = new Map<string, Set<string>>();
    const final = await new WorkflowRunner(workflow!, state, executors, {
      onChange: (s) => {
        if (s.currentNode && s.status === "running") {
          if (!columns.has(s.currentNode)) columns.set(s.currentNode, new Set());
          columns.get(s.currentNode)!.add(columnFor(s));
        }
      },
    }).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => s.nodeId),
      ["start", "toolchain", "preflight_compile", "preflight_lint", "fix_lints", "preflight_lint", "implement", "simplify_opus", "simplify_sol", "verify", "fixup", "verify", "exit"],
    );
    const opt = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options;
    assert.equal(opt("implement").model, "github-copilot/gpt-5.6-sol");
    assert.equal(opt("simplify_opus").model, "kiro/claude-opus-4-8");
    assert.equal(opt("simplify_sol").model, "github-copilot/gpt-5.6-sol");
    assert.equal(opt("simplify_sol").thinking, "max");
    assert.equal(opt("implement").thinking, "xhigh");
    const simplify = rec.prompts.find((p) => p.nodeId === "simplify_opus")!.text;
    assert.match(simplify, /Use the `subagent` tool/);
    assert.match(simplify, /git diff "\$PI_BOARD_BASE_BRANCH"\.\.\.HEAD/, "Diff gegen die Basis, nicht gegen den letzten Checkpoint");
    assert.doesNotMatch(simplify, /Use the \$\{AGENT_TOOL_NAME\} tool/, "Platzhalter von Fabro ist ersetzt");
    const env = { PI_BOARD_RUN_ID: "f1", PI_BOARD_BRANCH: "run/f1", PI_BOARD_BASE_BRANCH: "main" };
    assert.deepEqual(rec.envs[0], env, "Commands kennen Run und Basis-Branch");
    assert.deepEqual(opt("simplify_opus").env, env, "pi-Sessions bekommen dieselbe Umgebung");
    for (const id of ["toolchain", "preflight_compile", "preflight_lint", "fix_lints", "implement", "simplify_opus", "simplify_sol"]) {
      assert.deepEqual([...(columns.get(id) ?? [])], ["working"], `${id} läuft in Working`);
    }
    for (const id of ["verify", "fixup"]) assert.deepEqual([...(columns.get(id) ?? [])], ["verify"], `${id} läuft in Verify`);
  });

  describe("Versionen mit Zeitbudget", () => {
    const MIN = 60_000;
    /** Mock mit Uhr: jede LLM-Antwort kostet `cost` Minuten; checkpoint erzeugt einen neuen Commit */
    function versionsSetup(
      answers: Record<string, string[]>,
      commands: number[],
      cost: Record<string, number>,
      source?: string,
      hook?: (nodeId: string, state: RunState, runner: WorkflowRunner) => void,
    ) {
      const wfPath = join(BUNDLED_WORKFLOWS, "versions.fabro");
      const { workflow, diagnostics } = loadWorkflowSource(source ?? readFileSync(wfPath, "utf8"), wfPath);
      assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
      let clock = 1_000_000;
      const state = createRunState({
        id: "v1x", title: "Rechner", workflow: workflow!, workflowPath: wfPath, repo: "", repoName: "", worktree: "/tmp/v", branch: "run/v1x", baseBranch: "main",
        inputs: { task: "Rechner" },
      });
      const { executors, rec } = mockExecutors({ llm: answers }, () => state.currentNode ?? "");
      const checkScript = workflow!.nodes.get("checks")?.attrs.script?.text;
      const codes = [...commands];
      let sha = 0;
      const tags: string[] = [];
      const base = executors.openSession.bind(executors);
      executors.openSession = async (o) => {
        const s = await base(o);
        const prompt = s.prompt.bind(s);
        return { ...s, prompt: async (t: string) => {
          hook?.(state.currentNode ?? "", state, runner);
          const r = await prompt(t);
          clock += (cost[state.currentNode ?? ""] ?? 1) * MIN;
          sha++; // jede LLM-Stage ändert Code
          return r;
        } };
      };
      executors.runCommand = async (o) => {
        rec.commands.push(o.script);
        const exitCode = o.script === checkScript ? (codes.shift() ?? 0) : 0;
        return { exitCode, output: `checks exit ${exitCode}`, timedOut: false };
      };
      executors.checkpoint = async () => true;
      executors.head = async () => `sha${String(sha).padStart(7, "0")}`;
      executors.tag = async (_cwd, name) => {
        tags.push(name);
        return `sha${String(sha).padStart(7, "0")}`;
      };
      const runner = new WorkflowRunner(workflow!, state, executors, { now: () => clock });
      return { runner, state, rec, tags, advance: (m: number) => (clock += m * MIN) };
    }
    const incomplete = (next: string) => `{"outcome":"succeeded","preferred_next_label":"Nächste Version","context_updates":{"goal_status":"incomplete","next_version":"${next}"}}`;

    it("veröffentlicht Versionen bis das Budget aufgebraucht ist", async () => {
      const { runner, state, rec, tags } = versionsSetup(
        { audit: [incomplete("Klammern"), incomplete("Prozent"), incomplete("x")] },
        [0, 1, 0, 0],
        { next: 5, fix: 3, audit: 2 },
      );
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(
        final.history.map((s) => `${s.nodeId}:${s.status}${s.summary?.includes("v") ? `(${s.summary})` : ""}`),
        [
          "start:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v1)", "audit:succeeded",
          "next:succeeded", "checks:failed", "fix:succeeded", "checks:succeeded(exit 0 · v2)", "audit:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v3)",
          "exit:succeeded",
        ],
      );
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2", "run/v1x/v3"]);
      assert.deepEqual(final.versions?.map((v) => [v.n, Math.round(v.elapsedMs / MIN)]), [[1, 5], [2, 15], [3, 22]]);
      assert.equal(final.context["internal.budget_exhausted"], true);
      assert.equal(final.history.at(-2)?.route, "Bedingung outcome=succeeded && internal.budget_exhausted || outcome=succeeded && internal.stop_requested");
      // Budget und Versionsstand stehen in den Prompts
      const nexts = rec.prompts.filter((p) => p.nodeId === "next");
      assert.match(nexts[0]!.text, /Zeitbudget: 20 von 20 Min übrig[\s\S]*Noch keine Version veröffentlicht/);
      assert.match(nexts[1]!.text, /Zeitbudget: 13 von 20 Min übrig[\s\S]*Veröffentlichte Versionen: v1/);
      assert.match(nexts[1]!.text, /Neu seit deiner letzten Stage[\s\S]*Klammern/, "Audit-Vorschlag erreicht next");
      assert.equal(final.activeMs, 22 * MIN);
    });

    it("endet nach dem Ziel, ohne das Budget auszuschöpfen", async () => {
      const done = '{"outcome":"succeeded","preferred_next_label":"Ziel erreicht","context_updates":{"goal_status":"complete","next_version":""}}';
      const { runner, tags } = versionsSetup({ audit: [incomplete("mehr"), done] }, [0, 0], { next: 2, audit: 1 });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.history.at(-2)?.nodeId, "audit");
    });

    it("weicher Stopp: laufende Version fertig machen, dann enden", async () => {
      // Stopp, während die zweite Version gebaut wird
      const { runner, tags } = versionsSetup({ audit: [incomplete("a"), incomplete("b")] }, [0, 0, 0], { next: 1, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1) r.requestStop();
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.context["internal.stop_requested"], true);
    });

    it("taggt nicht, wenn sich seit der letzten Version nichts geändert hat", async () => {
      const source = `digraph V { graph [budget="10m"] start [shape=Mdiamond] exit [shape=Msquare]
        a [script="true", version=true]
        b [script="true", version=true]
        start -> a -> b -> exit }`;
      const { runner, tags } = versionsSetup({}, [], {}, source.replace(/checks/g, "a"));
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1"]);
      assert.equal(final.versions?.length, 1);
    });

    it("Budget im Lauf ändern", async () => {
      const answers = { audit: Array.from({ length: 8 }, (_, i) => incomplete(`n${i}`)) };
      const { runner } = versionsSetup(answers, Array(10).fill(0), { next: 6, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1 && s.budgetMs === 20 * MIN) r.setBudget(40 * MIN);
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.ok((final.versions?.length ?? 0) >= 5, `mehr Versionen mit größerem Budget (${final.versions?.length})`);
    });
  });

  describe("Fortsetzen nach Unterbrechung", () => {
    /** Run bis zu einem Knoten laufen lassen, abbrechen und als unterbrochen markieren */
    async function interruptAt(source: string, script: Script, nodeId: string, inputs: Record<string, string> = {}) {
      const { runner, state, rec } = setup(source, script, inputs);
      const done = runner.run();
      await waitFor(() => state.currentNode === nodeId && (state.status === "waiting" || state.history.at(-1)?.status === "running"));
      await runner.cancel();
      await done;
      state.status = "interrupted"; // so speichert der RunManager beim Beenden
      return { state, rec };
    }

    it("stellt ein offenes Human-Gate neu und zählt den Besuch nicht doppelt", async () => {
      const { state } = await interruptAt(FEATURE, { llm: { review: ['{"outcome": "succeeded"}'] } }, "approve", { task: "x" });
      assert.equal(state.visits.approve, 1);
      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "");
      const runner = new WorkflowRunner(workflow!, state, executors);
      assert.equal(runner.resuming, true);
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      assert.equal(state.visits.approve, 1, "unterbrochener Besuch wird wiederholt, nicht gezählt");
      assert.equal(state.resumes, 1);
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      const final = await done;
      assert.equal(final.status, "succeeded", final.error);
      const approves = final.history.filter((s) => s.nodeId === "approve").map((s) => s.status);
      assert.deepEqual(approves, ["cancelled", "succeeded"]);
      assert.equal(final.finishedAt !== undefined && final.error === undefined, true);
    });

    it("öffnet die gespeicherte Thread-Session wieder und schickt nur das Delta", async () => {
      // Unterbrechen in "fix" (Thread impl), nachdem implement die Session geöffnet hat
      // fix hängt, damit wir mitten in der Thread-Stage unterbrechen
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      assert.ok(state.threads?.impl, "Thread-Info gespeichert");
      state.threads!.impl!.sessionFile = "/tmp/impl.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: true });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      const resumedPrompt = rec.prompts[0]!;
      assert.equal(resumedPrompt.options.resumeSessionFile, "/tmp/impl.jsonl");
      assert.doesNotMatch(resumedPrompt.text, /Kontext aus dem bisherigen Lauf/, "fortgesetzte Session: keine Präambel");
      assert.match(resumedPrompt.text, /Neu seit deiner letzten Stage[\s\S]*checks \(command\): failed/);
    });

    it("startet ohne gespeicherte Session neu mit ausführlicher Präambel", async () => {
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      state.threads!.impl!.sessionFile = "/gibt/es/nicht.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: false });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      assert.match(rec.prompts[0]!.text, /Kontext aus dem bisherigen Lauf[\s\S]*Bisherige Stages/);
    });

    it("bricht ab, wenn der Knoten im Workflow nicht mehr existiert", async () => {
      const { state } = await interruptAt(FEATURE, {}, "approve", { task: "x" });
      const changed = FEATURE.replace(/approve/g, "freigabe");
      const { workflow } = loadWorkflowSource(changed);
      const { executors } = mockExecutors({}, () => "");
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "failed");
      assert.match(final.error ?? "", /Knoten "approve" gibt es im Workflow nicht mehr/);
    });
  });

  it("gibt pi.extensions, pi.skills und pi.mcp als pi-Argumente weiter", async () => {
    const { runner, rec } = setup(
      `digraph P { graph [pi.extensions=none, pi.mcp=false]
        start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a"]
        b [prompt="b", pi.extensions="builtin:mcp", pi.skills=none, pi.mcp=true]
        c [prompt="c", pi.extensions=all, pi.mcp=true]
        start -> a -> b -> c -> exit }`,
      {},
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    const args = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options.resourceArgs;
    assert.deepEqual(args("a"), ["--no-extensions", "--no-mcp"]);
    assert.deepEqual(args("b"), ["--no-extensions", "-e", "builtin:mcp", "--no-skills"]);
    assert.equal(args("c"), undefined, "pi-Standard: keine zusätzlichen Argumente");
  });

  it("fordert fehlendes Routing-JSON nach und scheitert nach output_retries", async () => {
    const { runner, rec } = setup(
      `digraph R { start [shape=Mdiamond] exit [shape=Msquare]
        judge [prompt="urteile", output_schema="routing", output_retries=1]
        start -> judge
        judge -> exit [condition="outcome=succeeded"] }`,
      { llm: { judge: ["kein json", "immer noch nicht"] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(rec.prompts.length, 2);
    assert.match(rec.prompts[1]!.text, /kein gültiges Routing-JSON/);
  });

  it("wertet Conditional-Knoten mit dem Ergebnis der vorigen Stage aus", async () => {
    const { runner } = setup(
      `digraph C { start [shape=Mdiamond] exit [shape=Msquare]
        test [script="make test"]
        gate [shape=diamond]
        fix [prompt="fix"]
        start -> test -> gate
        gate -> exit [condition="outcome=succeeded"]
        gate -> fix  [condition="outcome=failed"]
        fix -> test }`,
      { commands: { "make test": [2, 0] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "test", "gate", "fix", "test", "gate", "exit"]);
  });

  it("nutzt freeform-Kanten und Inputs im Script", async () => {
    const { runner, state, rec } = setup(
      `digraph F { start [shape=Mdiamond] exit [shape=Msquare]
        ask [shape=hexagon, label="Was soll ich tun?"]
        doit [script="echo {{ inputs.name }}"]
        start -> ask
        ask -> doit [freeform=true]
        doit -> exit }`,
      {},
      { name: "it's me" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    assert.equal(state.pending?.freeform, true);
    assert.equal(state.pending?.options.length, 0);
    runner.answer(state.pending!.id, { text: "Mach es so" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.context["human.gate.text"], "Mach es so");
    assert.deepEqual(rec.commands, [`echo 'it'\\''s me'`]);
  });

  it("bricht bei cancel sauber ab", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    await runner.cancel();
    const final = await done;
    assert.equal(final.status, "cancelled");
    assert.equal(final.pending, undefined);
    assert.equal(final.history.at(-1)?.status, "cancelled");
  });

  it("wiederholt Knoten bei Ausführungsfehlern bis max_retries", async () => {
    const { workflow } = loadWorkflowSource(`digraph E { start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="x", max_retries=1]
      start -> a -> exit
      a -> exit [condition="outcome=failed"] }`);
    const state = createRunState({
      id: "e", title: "t", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "", branch: "", baseBranch: "", inputs: {},
    });
    let opened = 0;
    const runner = new WorkflowRunner(workflow!, state, {
      async openSession() {
        opened++;
        throw new Error("pi nicht gefunden");
      },
      async runCommand() {
        return { exitCode: 0, output: "", timedOut: false };
      },
    });
    const final = await runner.run();
    assert.equal(opened, 2);
    assert.equal(final.status, "succeeded", "outcome=failed-Kante führt zum Exit");
    assert.equal(final.history[1]?.status, "failed");
    assert.match(final.history[1]?.error ?? "", /pi nicht gefunden/);
  });
});
