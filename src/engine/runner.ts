// Executes a workflow graph: one node after another, edge selection as in Fabro.
// The executors do the actual work (pi over RPC, shell, git); the runner takes care of
// ordering, context, visit counters, retries, human gates and cancellation.

import { randomUUID } from "node:crypto";
import { buildGate, matchOption } from "../workflow/human.ts";
import { type Workflow, type WorkflowEdge, type WorkflowNode, bool, int, outgoing, parseDuration, startNode, str } from "../workflow/model.ts";
import { type Outcome, type RoutingDirective, extractDirective } from "../workflow/routing.ts";
import { type StageOutcome, retryTarget, selectNext } from "../workflow/select.ts";
import { parseStylesheet, resolveStyle } from "../workflow/stylesheet.ts";
import { type TemplateScope, pythonQuote, render, shellQuote } from "../workflow/template.ts";
import { describePiResources, piResourceArgs, resolvePiResources } from "../workflow/pi-resources.ts";
import { budgetStatus, buildDelta, buildPreamble, routingContract } from "./preamble.ts";
import type {
  Executors,
  LlmSession,
  LogEntry,
  PendingQuestion,
  QuestionAnswer,
  RunState,
  RunStats,
  StageRecord,
  UiRequest,
  UiResponse,
} from "./types.ts";
import { PHASES, type Phase } from "./types.ts";

export interface RunnerOptions {
  onChange?: (state: RunState) => void;
  onLog?: (entry: LogEntry) => void;
  vars?: Record<string, string>;
  /** Clock (for tests); default Date.now */
  now?: () => number;
  /** Check interval for budget_steer in ms (for tests); default 5000 */
  budgetTickMs?: number;
}

const RETRY_PRESETS: Record<string, number> = { none: 1, standard: 5, aggressive: 5, linear: 3, patient: 3 };
const MAX_CONTEXT_OUTPUT = 20_000;

/** Net runtime of a run (also for display, without a runner) */
export function elapsedOf(state: RunState, now: number): number {
  return (state.activeMs ?? 0) + (state.activeSince !== undefined && state.finishedAt === undefined ? Math.max(0, now - state.activeSince) : 0);
}

/** Remaining budget in ms, undefined without a budget */
export function remainingOf(state: RunState, now: number): number | undefined {
  return state.budgetMs === undefined ? undefined : Math.max(0, state.budgetMs - elapsedOf(state, now));
}

/** First line of the form "FAIL: …", "ERROR: …" or "Fehler: …" without the prefix, at most 200 characters */
export function failLine(output: string): string | undefined {
  for (const line of output.split("\n")) {
    const m = /^\s*(?:FAIL|ERROR|Fehler):\s*(\S.*)$/.exec(line);
    if (m) return m[1]!.trim().slice(0, 200);
  }
  return undefined;
}

class CancelledError extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "CancelledError";
  }
}

interface NodeResult {
  outcome: StageOutcome;
  summary?: string;
  context?: Record<string, unknown>;
  model?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class WorkflowRunner {
  readonly state: RunState;
  private readonly workflow: Workflow;
  private readonly executors: Executors;
  private readonly options: RunnerOptions;
  private readonly threads = new Map<string, LlmSession>();
  private readonly sessionStats = new Map<LlmSession | string, RunStats>();
  private activeSession: LlmSession | undefined;
  private commandAbort: AbortController | undefined;
  private pendingAnswer: Deferred<QuestionAnswer> | undefined;
  private cancelled = false;
  private stylesheet: ReturnType<typeof parseStylesheet> = [];
  private incoming: WorkflowEdge | undefined;
  private budgetTimer: NodeJS.Timeout | undefined;
  private budgetSteered = false;

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  constructor(workflow: Workflow, state: RunState, executors: Executors, options: RunnerOptions = {}) {
    this.workflow = workflow;
    this.state = state;
    this.executors = executors;
    this.options = options;
    // An interrupted or cancelled run with a current node is resumed
    this.resuming = (state.status === "interrupted" || state.status === "cancelled") && state.currentNode !== undefined;
  }

  /** Is this runner resuming an interrupted run? */
  readonly resuming: boolean;

  // ---------------------------------------------------------------- External control

  /** Answer to the open question (human gate or extension dialog) */
  answer(questionId: string, answer: QuestionAnswer): boolean {
    if (!this.state.pending || this.state.pending.id !== questionId || !this.pendingAnswer) return false;
    const d = this.pendingAnswer;
    this.pendingAnswer = undefined;
    d.resolve(answer);
    return true;
  }

  async steer(text: string): Promise<boolean> {
    if (!this.activeSession) return false;
    this.log({ kind: "user", text: `steer › ${text}` });
    await this.activeSession.steer(text);
    return true;
  }

  async followUp(text: string): Promise<boolean> {
    if (!this.activeSession) return false;
    this.log({ kind: "user", text: `follow-up › ${text}` });
    await this.activeSession.followUp(text);
    return true;
  }

  canSteer(): boolean {
    return this.activeSession !== undefined;
  }

  /** Soft stop: finish the current version, then end (condition internal.stop_requested) */
  requestStop(): void {
    if (this.state.stopRequested) return;
    this.state.stopRequested = true;
    this.updateBudgetContext();
    this.log({ kind: "info", text: "Stop requested: ending after the current version" });
    if (bool(this.workflow.attrs, "budget_steer") && this.activeSession) {
      void this.activeSession.steer("Stop requested: finish the current version cleanly and do not start anything new.").catch(() => {});
    }
    this.changed();
  }

  /** Set or change the time budget; undefined removes the budget */
  setBudget(ms: number | undefined): void {
    if (ms === undefined) delete this.state.budgetMs;
    else this.state.budgetMs = ms;
    this.budgetSteered = false;
    this.updateBudgetContext();
    this.log({ kind: "info", text: ms === undefined ? "Time budget removed" : `Time budget set to ${Math.round(ms / 60_000)} min` });
    this.changed();
  }

  /** Net runtime in ms (excluding pauses between interruption and resume) */
  elapsedMs(): number {
    return elapsedOf(this.state, this.now());
  }

  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.commandAbort?.abort();
    if (this.pendingAnswer) {
      const d = this.pendingAnswer;
      this.pendingAnswer = undefined;
      d.reject(new CancelledError());
    }
    await this.activeSession?.abort().catch(() => {});
  }

  // ---------------------------------------------------------------- Execution

  async run(): Promise<RunState> {
    try {
      this.prepare();
      let currentId = this.state.currentNode ?? startNode(this.workflow)?.id;
      if (!currentId) throw new Error("Workflow has no start node");
      if (this.resuming) {
        if (!this.workflow.nodes.has(currentId)) throw new Error(`Cannot resume: node "${currentId}" no longer exists in the workflow`);
        this.prepareResume(currentId);
      }

      while (true) {
        if (this.cancelled) throw new CancelledError();
        const node = this.workflow.nodes.get(currentId);
        if (!node) throw new Error(`Node "${currentId}" does not exist`);

        if (node.type === "exit") {
          const unmet = this.unmetGoalGate();
          if (unmet) {
            const target = retryTarget(this.workflow, unmet);
            if (!target) throw new Error(`Goal gate "${unmet}" not met`);
            this.log({ kind: "info", text: `Goal gate ${unmet} not met, continuing at ${target}` });
            currentId = target;
            this.incoming = undefined;
            continue;
          }
          this.enterNode(node);
          const stage = this.beginStage(node);
          this.finishStage(stage, "succeeded");
          this.finish("succeeded");
          return this.state;
        }

        this.enterNode(node);
        const stage = this.beginStage(node);
        const result = await this.executeWithRetries(node, stage);

        const updates = result.context ?? {};
        Object.assign(this.state.context, updates);
        if (bool(node.attrs, "version") && (result.outcome.status === "succeeded" || result.outcome.status === "partially_succeeded")) {
          if (result.summary !== undefined) stage.summary = result.summary;
          await this.publishVersion(node, stage);
          result.summary = stage.summary;
        }
        this.updateBudgetContext();
        const selection = selectNext(this.workflow, node.id, result.outcome, this.state.context);
        if (node.type !== "conditional") {
          this.state.context.outcome = selection.status;
          if (result.outcome.preferredLabel !== undefined) this.state.context.preferred_label = result.outcome.preferredLabel;
          else delete this.state.context.preferred_label;
        }
        stage.route = selection.reason;
        if (result.summary !== undefined) stage.summary = result.summary;
        if (result.model !== undefined) stage.model = result.model;
        if (selection.next) stage.next = selection.next;
        this.finishStage(stage, selection.status);

        if (!selection.next) {
          const why = selection.status === "failed"
            ? `"${node.id}" failed${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""} (${selection.reason})`
            : `No matching edge from "${node.id}" (${selection.reason})`;
          throw new Error(why);
        }
        this.incoming = selection.edge;
        currentId = selection.next;
      }
    } catch (err) {
      if (err instanceof CancelledError || this.cancelled) {
        this.markRunningStage("cancelled");
        this.finish("cancelled");
      } else {
        this.markRunningStage("failed", (err as Error).message);
        this.state.error = (err as Error).message;
        this.finish("failed");
      }
      return this.state;
    } finally {
      await this.closeAllSessions();
    }
  }

  private prepare(): void {
    const scope = this.templateScope(false);
    const sheet = str(this.workflow.attrs, "model_stylesheet");
    if (sheet) this.stylesheet = parseStylesheet(render(sheet, scope));
    this.state.context["graph.goal"] = this.state.goal;
    this.state.context["internal.run_id"] = this.state.id;
    this.state.context["internal.work_dir"] = this.state.worktree;
    this.state.threads ??= {};
    this.state.versions ??= [];
    this.state.activeMs ??= 0;
    this.state.activeSince = this.now();
    if (this.state.budgetMs === undefined) {
      const budget = parseDuration(str(this.workflow.attrs, "budget"));
      if (budget !== undefined) this.state.budgetMs = budget;
    }
    this.updateBudgetContext();
    if (this.state.budgetMs !== undefined && bool(this.workflow.attrs, "budget_steer")) {
      this.budgetTimer = setInterval(() => this.budgetTick(), this.options.budgetTickMs ?? 5000);
      this.budgetTimer.unref?.();
    }
    if (this.resuming) {
      this.state.resumes = (this.state.resumes ?? 0) + 1;
      delete this.state.error;
      delete this.state.finishedAt;
      delete this.state.pending;
    }
    this.state.status = "running";
    this.changed();
  }

  /**
   * Preparation for resuming: the interrupted node is executed again, its visit does not count
   * twice. The incoming edge (for fidelity/thread_id) is reconstructed from the history.
   */
  private prepareResume(nodeId: string): void {
    const visits = this.state.visits[nodeId] ?? 0;
    if (visits > 0) this.state.visits[nodeId] = visits - 1;
    const previous = [...this.state.history].reverse().find((s) => s.next === nodeId);
    if (previous) this.incoming = outgoing(this.workflow, previous.nodeId).find((e) => e.to === nodeId);

    // If a thread points at the cancelled stage, reset it to the stage before: the delta block
    // then repeats what has happened since (pi may lose a cancelled message)
    const lastIndex = this.state.history.length - 1;
    for (const [key, info] of Object.entries(this.state.threads ?? {})) {
      if (info.lastIndex !== lastIndex) continue;
      let before = -1;
      for (let i = lastIndex - 1; i >= 0; i--) {
        const n = this.workflow.nodes.get(this.state.history[i]!.nodeId);
        if (n && this.threadKeyOf(n) === key) {
          before = i;
          break;
        }
      }
      info.lastIndex = before;
    }
    this.log({ kind: "info", text: `⟲ resumed at ${nodeId}` });
  }

  /** Thread of a node without edge overrides (for the history) */
  private threadKeyOf(node: WorkflowNode): string | undefined {
    if (node.type !== "agent") return undefined;
    const fidelity = str(node.attrs, "fidelity") ?? str(this.workflow.attrs, "default_fidelity") ?? "compact";
    if (fidelity !== "full") return undefined;
    return str(node.attrs, "thread_id") ?? str(this.workflow.attrs, "default_thread") ?? "__run__";
  }

  private templateScope(withGoal = true): TemplateScope {
    return {
      ...(withGoal ? { goal: this.state.goal } : {}),
      inputs: this.state.inputs,
      vars: this.options.vars ?? {},
    };
  }

  private enterNode(node: WorkflowNode): void {
    const visits = (this.state.visits[node.id] ?? 0) + 1;
    const limit = int(node.attrs, "max_visits") ?? int(this.workflow.attrs, "max_node_visits") ?? 0;
    if (limit > 0 && visits > limit) {
      const source = int(node.attrs, "max_visits") !== undefined ? "node" : "graph";
      throw new Error(`Node "${node.id}" visited ${visits - 1}× (${source} limit ${limit}); the run is stuck in a loop`);
    }
    this.state.visits[node.id] = visits;
    this.state.currentNode = node.id;
    this.state.currentType = node.type;
    const phase = str(node.attrs, "phase");
    if (phase !== undefined && PHASES.has(phase)) this.state.currentPhase = phase as Phase;
    else delete this.state.currentPhase;
    this.state.context.current_node = node.id;
    this.state.context["internal.node_visit_count"] = visits;
    this.updateBudgetContext();
    // Verify phase: explicitly via phase="verify", otherwise from the first command node
    if (this.state.currentPhase ? this.state.currentPhase === "verify" : node.type === "command") this.state.verifyStarted = true;
  }

  private beginStage(node: WorkflowNode): StageRecord {
    const stage: StageRecord = {
      nodeId: node.id,
      type: node.type,
      label: node.label,
      visit: this.state.visits[node.id] ?? 1,
      status: "running",
      startedAt: Date.now(),
    };
    this.state.history.push(stage);
    this.changed();
    return stage;
  }

  private finishStage(stage: StageRecord, status: StageRecord["status"]): void {
    stage.status = status;
    stage.endedAt = Date.now();
    this.changed();
  }

  private markRunningStage(status: StageRecord["status"], error?: string): void {
    const stage = this.state.history.at(-1);
    if (stage && (stage.status === "running" || stage.status === "waiting")) {
      stage.status = status;
      stage.endedAt = Date.now();
      if (error) stage.error = error;
    }
    delete this.state.pending;
  }

  /** Update budget, version and stop values in the context (for conditions) */
  private updateBudgetContext(): void {
    const ctx = this.state.context;
    const elapsed = this.elapsedMs();
    ctx["internal.elapsed_min"] = Math.round((elapsed / 60_000) * 10) / 10;
    const remaining = remainingOf(this.state, this.now());
    if (remaining === undefined) {
      delete ctx["internal.remaining_min"];
      ctx["internal.budget_exhausted"] = false;
    } else {
      ctx["internal.remaining_min"] = Math.round((remaining / 60_000) * 10) / 10;
      ctx["internal.budget_exhausted"] = remaining === 0;
    }
    ctx["internal.stop_requested"] = this.state.stopRequested === true;
    ctx["internal.version_count"] = this.state.versions?.length ?? 0;
  }

  /** budget_steer: notify once when the budget runs out during an LLM stage */
  private budgetTick(): void {
    this.updateBudgetContext();
    if (this.budgetSteered || !this.activeSession) return;
    if (remainingOf(this.state, this.now()) !== 0) return;
    this.budgetSteered = true;
    this.log({ kind: "info", text: "Time budget used up, notifying the agent" });
    void this.activeSession.steer("The time budget is used up. Finish the current work cleanly in a runnable state and do not start anything new.").catch(() => {});
  }

  /**
   * Publish a version (node with version=true after success): commit changes and
   * tag HEAD as run/<id>/v<n>. No tag is created if nothing changed since the last version.
   */
  private async publishVersion(node: WorkflowNode, stage: StageRecord): Promise<void> {
    if (!this.executors.tag || !this.executors.head) {
      this.log({ kind: "info", text: `${node.id}: versions are not tagged without git` });
      return;
    }
    const versions = (this.state.versions ??= []);
    const n = versions.length + 1;
    try {
      await this.executors.checkpoint?.(this.state.worktree, `pi-board(${this.state.id}): v${n}`);
      const head = await this.executors.head(this.state.worktree);
      const last = versions.at(-1);
      if (last && last.commit === head) {
        this.log({ kind: "info", text: `No change since v${last.n}, no new version` });
        return;
      }
      const tag = `run/${this.state.id}/v${n}`;
      const commit = await this.executors.tag(this.state.worktree, tag, `${this.state.title} – v${n} (${this.state.workflowName}, ${node.id})`);
      versions.push({ n, tag, commit, nodeId: node.id, at: this.now(), elapsedMs: this.elapsedMs() });
      this.state.context.version = n;
      stage.summary = stage.summary ? `${stage.summary} · v${n}` : `v${n}`;
      this.log({ kind: "info", text: `★ Version v${n} published (${tag}, ${commit.slice(0, 7)})` });
    } catch (err) {
      this.log({ kind: "error", text: `Version v${n} could not be tagged: ${(err as Error).message}` });
    }
  }

  private finish(status: RunState["status"]): void {
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.state.activeMs = this.elapsedMs();
    delete this.state.activeSince;
    this.state.status = status;
    this.state.finishedAt = Date.now();
    delete this.state.pending;
    this.changed();
  }

  private unmetGoalGate(): string | undefined {
    for (const node of this.workflow.nodes.values()) {
      if (!bool(node.attrs, "goal_gate")) continue;
      const last = [...this.state.history].reverse().find((s) => s.nodeId === node.id);
      if (!last || (last.status !== "succeeded" && last.status !== "partially_succeeded")) return node.id;
    }
    return undefined;
  }

  private maxAttempts(node: WorkflowNode): number {
    const preset = str(node.attrs, "retry_policy");
    if (preset && RETRY_PRESETS[preset] !== undefined) return RETRY_PRESETS[preset]!;
    const retries = int(node.attrs, "max_retries") ?? int(this.workflow.attrs, "default_max_retries") ?? 0;
    return Math.max(0, retries) + 1;
  }

  /** Retries a node only on execution errors (process crashed etc.), not on outcome=failed */
  private async executeWithRetries(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const attempts = this.maxAttempts(node);
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      stage.attempts = attempt;
      try {
        return await this.executeNode(node, stage);
      } catch (err) {
        if (err instanceof CancelledError || this.cancelled) throw new CancelledError();
        lastError = err as Error;
        this.log({ kind: "error", text: `${node.id}: ${lastError.message}${attempt < attempts ? " – neuer Versuch" : ""}` });
        if (attempt < attempts) await new Promise((r) => setTimeout(r, Math.min(5000, 500 * 2 ** (attempt - 1))));
      }
    }
    const status: Outcome = bool(node.attrs, "allow_partial") ? "partially_succeeded" : "failed";
    stage.error = lastError?.message;
    return { outcome: { status, failureReason: lastError?.message ?? "unknown error" }, summary: "error" };
  }

  private async executeNode(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    switch (node.type) {
      case "start":
        return { outcome: { status: "succeeded" } };
      case "conditional": {
        // Fabro interpretation: conditions on the diamond see the outcome of the previous stage.
        const prev = this.state.context.outcome;
        const preferred = this.state.context.preferred_label;
        return {
          outcome: {
            status: (typeof prev === "string" ? prev : "succeeded") as Outcome,
            ...(typeof preferred === "string" ? { preferredLabel: preferred } : {}),
          },
        };
      }
      case "command":
        return this.executeCommand(node);
      case "human":
        return this.executeHuman(node, stage);
      case "agent":
      case "prompt":
        return this.executeLlm(node, stage);
      default:
        throw new Error(`Node type "${node.type}" is not supported`);
    }
  }

  // ---------------------------------------------------------------- Command

  private async executeCommand(node: WorkflowNode): Promise<NodeResult> {
    const language = str(node.attrs, "language") === "python" ? "python" : "shell";
    const script = render(str(node.attrs, "script") ?? "", this.templateScope(), language === "python" ? pythonQuote : shellQuote);
    this.log({ kind: "command", text: `$ ${script}` });
    this.commandAbort = new AbortController();
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const result = await this.executors.runCommand({
      cwd: this.state.worktree,
      script,
      language,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      env: this.runEnv(),
      signal: this.commandAbort.signal,
      onOutput: (chunk) => this.log({ kind: "command", text: chunk, append: true }),
    });
    this.commandAbort = undefined;
    if (this.cancelled) throw new CancelledError();

    const output = result.output.length > MAX_CONTEXT_OUTPUT ? result.output.slice(-MAX_CONTEXT_OUTPUT) : result.output;
    const context: Record<string, unknown> = { "command.output": output, last_stage: node.id };
    await this.checkpoint(node);

    if (result.timedOut) {
      return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context };
    }
    if (result.exitCode !== 0) {
      // A line "FAIL: …" (or "ERROR:", "Fehler:") in the output says more than the exit code
      const failText = failLine(result.output);
      const reason = failText ? `exit ${result.exitCode}: ${failText}` : `exit ${result.exitCode}`;
      return { outcome: { status: "failed", failureReason: reason }, summary: failText ?? `exit ${result.exitCode}`, context };
    }
    if (str(node.attrs, "output_schema") === "routing") {
      const { directive, error } = extractDirective(result.output);
      if (error || !directive) {
        return { outcome: { status: "failed", failureReason: error ?? "no routing directive in the output" }, summary: "routing missing", context };
      }
      Object.assign(context, directive.context_updates ?? {});
      return { outcome: this.outcomeFromDirective(directive), summary: "exit 0", context };
    }
    return { outcome: { status: "succeeded" }, summary: "exit 0", context };
  }

  // ---------------------------------------------------------------- Human gate

  private async executeHuman(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const gate = buildGate(this.workflow, node.id);
    const lastLlm = [...this.state.history].reverse().find((s) => s !== stage && (s.type === "agent" || s.type === "prompt"));
    const lastCmd = [...this.state.history].reverse().find((s) => s !== stage && s.type !== "human");
    let details: string | undefined;
    if (lastCmd?.type === "command") details = String(this.state.context["command.output"] ?? "");
    else if (lastLlm) details = String(this.state.context[`response.${lastLlm.nodeId}`] ?? "");

    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "gate",
      nodeId: node.id,
      title: gate.question,
      options: gate.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text, value: o.label })),
      freeform: gate.freeformTo !== undefined,
      createdAt: Date.now(),
      ...(details ? { details } : {}),
    };

    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const answer = await this.ask(question, stage, timeoutMs);
    const ctx: Record<string, unknown> = {};
    const prefix = `human.gate.${node.id}`;
    ctx[`${prefix}.question`] = gate.question;

    if (answer === "timeout") {
      const fallback = str(node.attrs, "human.default_choice");
      if (fallback) {
        ctx["human.gate.selected"] = "timeout";
        return { outcome: { status: "succeeded", suggestedNextIds: [fallback] }, summary: `Timeout → ${fallback}`, context: ctx };
      }
      return { outcome: { status: "failed", failureReason: "No answer (timeout)" }, summary: "Timeout", context: ctx };
    }
    if (answer.cancelled) {
      return { outcome: { status: "failed", failureReason: "Gate cancelled" }, summary: "cancelled", context: ctx };
    }

    const note = answer.text?.trim();
    const option = answer.value !== undefined
      ? gate.options.find((o) => o.label === answer.value)
      : note ? matchOption(gate, note) : undefined;

    if (option) {
      ctx["human.gate.selected"] = option.key ?? option.text;
      ctx["human.gate.label"] = option.label;
      ctx[`${prefix}.label`] = option.label;
      ctx[`${prefix}.answer`] = option.label;
      if (note && answer.value !== undefined) {
        ctx["human.gate.text"] = note;
        ctx[`${prefix}.answer`] = `${option.label}: ${note}`;
      }
      return {
        outcome: { status: "succeeded", preferredLabel: option.label },
        summary: note && answer.value !== undefined ? `${option.label} – "${note}"` : option.label,
        context: ctx,
      };
    }
    if (note && gate.freeformTo) {
      ctx["human.gate.selected"] = "freeform";
      ctx["human.gate.text"] = note;
      ctx[`${prefix}.answer`] = note;
      return { outcome: { status: "succeeded", suggestedNextIds: [gate.freeformTo] }, summary: `"${note}"`, context: ctx };
    }
    return { outcome: { status: "failed", failureReason: "Answer matches no option" }, summary: "invalid answer", context: ctx };
  }

  private async ask(question: PendingQuestion, stage: StageRecord, timeoutMs?: number): Promise<QuestionAnswer | "timeout"> {
    if (this.cancelled) throw new CancelledError();
    const d = deferred<QuestionAnswer>();
    this.pendingAnswer = d;
    this.state.pending = question;
    this.state.status = "waiting";
    const prevStatus = stage.status;
    stage.status = "waiting";
    this.changed();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = timeoutMs
        ? new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
          })
        : undefined;
      return await (timeout ? Promise.race([d.promise, timeout]) : d.promise);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.pendingAnswer === d) this.pendingAnswer = undefined;
      if (this.state.pending?.id === question.id) delete this.state.pending;
      if (!this.cancelled) {
        this.state.status = "running";
        stage.status = prevStatus === "waiting" ? "running" : prevStatus;
      }
      this.changed();
    }
  }

  /** Dialogs from pi extensions (select/confirm/input/editor) show up as a question on the board */
  private async handleUiRequest(nodeId: string, stage: StageRecord, request: UiRequest): Promise<UiResponse> {
    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "extension",
      nodeId,
      title: request.title,
      ...(request.message ? { message: request.message } : {}),
      ...(request.prefill ? { details: request.prefill } : {}),
      options:
        request.method === "select"
          ? (request.options ?? []).map((o) => ({ text: o, value: o }))
          : request.method === "confirm"
            ? [{ key: "Y", text: "Ja", value: "yes" }, { key: "N", text: "Nein", value: "no" }]
            : [],
      freeform: request.method === "input" || request.method === "editor",
      method: request.method,
      createdAt: Date.now(),
    };
    try {
      const answer = await this.ask(question, stage);
      if (answer === "timeout" || answer.cancelled) return { cancelled: true };
      if (request.method === "confirm") return { confirmed: answer.value === "yes" || answer.confirmed === true };
      if (request.method === "select") return answer.value !== undefined ? { value: answer.value } : { cancelled: true };
      return { value: answer.text ?? "" };
    } catch {
      return { cancelled: true };
    }
  }

  // ---------------------------------------------------------------- LLM (agent / prompt)

  private resolveModel(node: WorkflowNode): { model?: string; provider?: string; thinking?: string } {
    const style = resolveStyle(this.stylesheet, { id: node.id, shape: node.shape, classes: node.classes });
    const model = str(node.attrs, "model") ?? style.model;
    const provider = str(node.attrs, "provider") ?? style.provider;
    const effort = str(node.attrs, "reasoning_effort") ?? style.reasoning_effort;
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(effort ? { thinking: effort } : {}),
    };
  }

  private async executeLlm(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const kind = node.type === "prompt" ? "prompt" : "agent";
    const fidelity = this.incoming?.fidelity ?? str(node.attrs, "fidelity") ?? str(this.workflow.attrs, "default_fidelity") ?? "compact";
    const threadId = this.incoming?.threadId ?? str(node.attrs, "thread_id") ?? str(this.workflow.attrs, "default_thread");
    // fidelity=full continues the session; without thread_id that is the shared run thread.
    // Prompt nodes always run in a separate session without tools.
    const threadKey = kind === "agent" && fidelity === "full" ? (threadId ?? "__run__") : undefined;
    const modelInfo = this.resolveModel(node);
    const resources = resolvePiResources(node.attrs, this.workflow.attrs);
    const resourceArgs = piResourceArgs(resources);
    this.state.context["internal.fidelity"] = fidelity;
    if (threadKey) this.state.context["internal.thread_id"] = threadKey;

    const existing = threadKey ? this.threads.get(threadKey) : undefined;
    const saved = threadKey ? this.state.threads?.[threadKey] : undefined;
    const stageIndex = this.state.history.indexOf(stage);

    // After a restart: reopen the saved thread session
    const resumeFile = !existing && saved?.sessionFile ? saved.sessionFile : undefined;
    const session = existing ?? (await this.executors.openSession({
      runId: this.state.id,
      nodeId: node.id,
      kind,
      cwd: this.state.worktree,
      ...modelInfo,
      ...(resourceArgs.length > 0 ? { resourceArgs } : {}),
      ...(resumeFile ? { resumeSessionFile: resumeFile } : {}),
      env: this.runEnv(),
      sessionName: `pi-board · ${this.state.title} · ${threadKey ?? node.id}`,
      onLog: (entry) => this.log(entry),
      onStats: (stats) => this.updateStats(threadKey ?? `${node.id}#${stage.visit}`, stats),
      onUiRequest: (request) => this.handleUiRequest(this.state.currentNode ?? node.id, this.state.history.at(-1) ?? stage, request),
    }));
    const continued = existing !== undefined || (resumeFile !== undefined && session.resumed === true);
    if (resumeFile) {
      this.log({ kind: "info", text: continued ? `Session of thread ${threadKey} resumed` : `Session of thread ${threadKey} not found, new session with summary` });
    }
    if (threadKey && !existing) {
      this.threads.set(threadKey, session);
      this.state.threads ??= {};
      this.state.threads[threadKey] = {
        ...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
        lastIndex: saved?.lastIndex ?? stageIndex,
      };
    }

    let promptText = render(str(node.attrs, "prompt") ?? "", this.templateScope());
    const usesVersions = [...this.workflow.nodes.values()].some((n) => bool(n.attrs, "version"));
    const status = budgetStatus(this.state, this.elapsedMs(), usesVersions);
    const head: string[] = [];
    if (!continued) {
      // new session; after a lost thread session, as in Fabro, with a detailed summary
      head.push(buildPreamble(this.state, resumeFile ? "summary:high" : fidelity));
    } else {
      // everything since this thread's last stage (also across a restart)
      const delta = buildDelta(this.state, (saved?.lastIndex ?? stageIndex) + 1, stageIndex);
      if (delta) head.push(delta);
    }
    if (status) head.push(status);
    promptText = `${head.length ? `${head.join("\n\n")}\n\n---\n\n` : ""}## Task: ${node.label}\n${promptText}`;
    if (threadKey && this.state.threads?.[threadKey]) this.state.threads[threadKey]!.lastIndex = stageIndex;
    const wantsRouting = str(node.attrs, "output_schema") === "routing";
    if (wantsRouting) {
      const edges = outgoing(this.workflow, node.id);
      promptText += `\n\n${routingContract(edges.map((e) => e.label).filter((l): l is string => !!l), [...new Set(edges.map((e) => e.to))])}`;
    }

    this.activeSession = session;
    if (modelInfo.model) this.state.model = modelInfo.model;
    // In a thread, the resources of the node that opened the session apply
    const resourceText = existing ? "" : describePiResources(resources);
    this.log({
      kind: "info",
      text: `▶ ${node.id} (${kind}${modelInfo.model ? ` · ${modelInfo.model}` : ""}${threadKey ? ` · thread ${threadKey}` : ""}${resourceText ? ` · ${resourceText}` : ""})`,
    });
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          this.log({ kind: "error", text: `${node.id}: timeout after ${str(node.attrs, "timeout")}, cancelling pi` });
          void session.abort();
        }, timeoutMs)
      : undefined;
    try {
      let result = await session.prompt(promptText);
      if (timedOut) {
        return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context: { last_stage: node.id } };
      }
      if (result.aborted || this.cancelled) throw new CancelledError();

      let { directive, error } = extractDirective(result.text);
      const retries = Math.max(0, int(node.attrs, "output_retries") ?? 2);
      for (let k = 0; wantsRouting && (!directive || error) && k < retries; k++) {
        this.log({ kind: "info", text: `Routing JSON missing or invalid${error ? ` (${error})` : ""}, correction ${k + 1}/${retries}` });
        result = await session.prompt(
          `Your response contains no valid routing JSON${error ? ` (${error})` : ""}. Reply now with only the JSON object.`,
        );
        if (result.aborted || this.cancelled) throw new CancelledError();
        ({ directive, error } = extractDirective(result.text));
      }

      const context: Record<string, unknown> = {
        last_stage: node.id,
        last_response: result.text.slice(0, 200),
        [`response.${node.id}`]: result.text,
      };
      if (kind === "agent") await this.checkpoint(node);

      if (wantsRouting && (!directive || error)) {
        return {
          outcome: { status: "failed", failureReason: error ?? "no routing directive" },
          summary: "routing missing",
          context,
          ...(modelInfo.model ? { model: modelInfo.model } : {}),
        };
      }
      Object.assign(context, directive?.context_updates ?? {});
      const outcome = directive ? this.outcomeFromDirective(directive) : { status: "succeeded" as Outcome };
      const summaryParts = [outcome.status !== "succeeded" ? outcome.status : "", outcome.preferredLabel ?? ""].filter(Boolean);
      return {
        outcome,
        ...(summaryParts.length ? { summary: summaryParts.join(" · ") } : {}),
        context,
        ...(modelInfo.model ? { model: modelInfo.model } : {}),
      };
    } finally {
      if (timer) clearTimeout(timer);
      this.activeSession = undefined;
      if (!threadKey) await session.close().catch(() => {});
    }
  }

  private outcomeFromDirective(directive: RoutingDirective): StageOutcome {
    return {
      status: directive.outcome ?? "succeeded",
      ...(directive.preferred_next_label ? { preferredLabel: directive.preferred_next_label } : {}),
      ...(directive.suggested_next_ids ? { suggestedNextIds: directive.suggested_next_ids } : {}),
      ...(directive.failure_reason ? { failureReason: directive.failure_reason } : {}),
    };
  }

  // ---------------------------------------------------------------- Helpers

  /** Environment for commands and pi: run, branch and base branch (e.g. for git diff "$PI_BOARD_BASE_BRANCH"...HEAD) */
  private runEnv(): Record<string, string> {
    return { PI_BOARD_RUN_ID: this.state.id, PI_BOARD_BRANCH: this.state.branch, PI_BOARD_BASE_BRANCH: this.state.baseBranch };
  }

  private async checkpoint(node: WorkflowNode): Promise<void> {
    if (!this.executors.checkpoint) return;
    try {
      const committed = await this.executors.checkpoint(this.state.worktree, `pi-board(${this.state.id}): ${node.id} #${this.state.visits[node.id] ?? 1}`);
      if (committed) this.log({ kind: "info", text: `Checkpoint committed after ${node.id}` });
    } catch (err) {
      this.log({ kind: "error", text: `Checkpoint failed: ${(err as Error).message}` });
    }
  }

  private updateStats(key: string, stats: RunStats): void {
    this.sessionStats.set(key, stats);
    let tokens = 0;
    let cost = 0;
    for (const s of this.sessionStats.values()) {
      tokens += s.tokens;
      cost += s.cost;
    }
    this.state.stats = { tokens, cost };
    this.changed();
  }

  private async closeAllSessions(): Promise<void> {
    const sessions = [...this.threads.values()];
    this.threads.clear();
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
  }

  private log(entry: Omit<LogEntry, "t" | "nodeId">): void {
    this.options.onLog?.({ t: Date.now(), nodeId: this.state.currentNode ?? "", ...entry });
  }

  private changed(): void {
    this.state.updatedAt = Date.now();
    this.options.onChange?.(this.state);
  }
}
