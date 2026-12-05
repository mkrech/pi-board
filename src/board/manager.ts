// RunManager: legt Runs an (Worktree + Zustand), startet die Runner, speichert den Zustand unter
// .board/runs/<id>.json und hält die Live-Logs für Watch.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowRunner } from "../engine/runner.ts";
import { createRunState } from "../engine/state.ts";
import type { Executors, LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import * as gitOps from "../exec/git.ts";
import { type LockInfo, acquireLock } from "./lock.ts";
import { createLocalExecutors } from "../exec/local.ts";
import { type LoadResult, loadWorkflowFile } from "../workflow/load.ts";
import { placeholders } from "../workflow/template.ts";
import { type Workflow, parseDuration, str } from "../workflow/model.ts";

export const BOARD_DIR = ".board";
const MAX_LOG = 3000;
const PERSIST_DELAY = 250;

export interface WorkflowInfo {
  path: string;
  name: string;
  /** aus pi-board mitgeliefertes Beispiel statt aus dem Repo */
  bundled: boolean;
  load: LoadResult;
  /** Namen der inputs.X-Platzhalter im Graph */
  inputs: string[];
}

export interface ManagedRun {
  state: RunState;
  runner?: WorkflowRunner;
  log: LogEntry[];
}

export interface ManagerOptions {
  repo: string;
  /** eigene Executors (Demo, Tests); sonst pi + Shell + git */
  executors?: (run: RunState) => Executors;
  /** ohne git: kein Worktree, kein Merge (Demo) */
  noGit?: boolean;
  piCommand?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const BUNDLED_WORKFLOWS = resolve(HERE, "../../examples/workflows");

/** Run als unterbrochen markieren; eine laufende oder wartende Stage gilt als abgebrochen */
function markInterrupted(state: RunState): void {
  // Endzeit = letzte Aktivität; beim Laden alter Stände nicht "jetzt", sonst zählt die Dauer weiter
  const end = state.finishedAt ?? state.updatedAt ?? Date.now();
  // Laufzeit bis zur letzten Aktivität mitnehmen (Absturz ohne sauberes Ende)
  if (state.activeSince !== undefined) {
    state.activeMs = (state.activeMs ?? 0) + Math.max(0, end - state.activeSince);
    delete state.activeSince;
  }
  state.status = "interrupted";
  state.error = "pi-board wurde beendet, während der Run lief";
  state.finishedAt = end;
  delete state.pending;
  const last = state.history.at(-1);
  if (last && (last.status === "running" || last.status === "waiting")) {
    last.status = "cancelled";
    last.endedAt ??= end;
  }
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

export class RunManager {
  readonly repo: string;
  readonly repoName: string;
  private readonly options: ManagerOptions;
  private readonly runs = new Map<string, ManagedRun>();
  private readonly listeners = new Set<() => void>();
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  private notifyScheduled = false;
  private shuttingDown = false;
  private releaseLock: (() => void) | undefined;

  constructor(options: ManagerOptions) {
    this.options = options;
    this.repo = options.repo;
    this.repoName = basename(options.repo);
  }

  get boardDir(): string {
    return join(this.repo, BOARD_DIR);
  }

  // ---------------------------------------------------------------- Beobachten

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    setImmediate(() => {
      this.notifyScheduled = false;
      for (const l of this.listeners) l();
    });
  }

  list(): RunState[] {
    return [...this.runs.values()].map((r) => r.state);
  }

  get(id: string): ManagedRun | undefined {
    return this.runs.get(id);
  }

  // ---------------------------------------------------------------- Sperre

  /**
   * Sperre für dieses Repo setzen (wirft LockError, wenn eine andere Instanz läuft).
   * Gibt die übernommene verwaiste Sperre zurück, falls es eine gab.
   */
  lock(): LockInfo | undefined {
    if (this.releaseLock) return undefined;
    this.ensureExcludes();
    const { release, tookOver } = acquireLock(this.boardDir);
    this.releaseLock = release;
    return tookOver;
  }

  unlock(): void {
    this.releaseLock?.();
    this.releaseLock = undefined;
  }

  // ---------------------------------------------------------------- Laden und Speichern

  /** Gespeicherte Runs laden; laufende gelten nach einem Neustart als unterbrochen */
  loadPersisted(): void {
    const dir = join(this.boardDir, "runs");
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const state = JSON.parse(readFileSync(join(dir, file), "utf8")) as RunState;
        if (state.merged) continue;
        // auch "interrupted" nachbessern: ältere Stände ließen die letzte Stage auf "running"
        if (state.status === "running" || state.status === "waiting" || state.status === "interrupted") markInterrupted(state);
        this.runs.set(state.id, { state, log: [] });
      } catch {
        // kaputte Datei überspringen
      }
    }
    this.notify();
  }

  private ensureBoardDirs(): void {
    mkdirSync(join(this.boardDir, "runs"), { recursive: true });
    mkdirSync(join(this.boardDir, "sessions"), { recursive: true });
    this.ensureExcludes();
  }

  /** Zustand, Sessions und Sperre nie committen: lokal ausschließen, ohne .gitignore zu ändern */
  private ensureExcludes(): void {
    if (this.options.noGit) return;
    try {
      const exclude = join(this.repo, ".git", "info", "exclude");
      if (existsSync(dirname(exclude))) {
        const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
        const missing = ["/.board/runs/", "/.board/sessions/", "/.board/lock"].filter((l) => !current.split("\n").includes(l));
        if (missing.length > 0) appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
      }
    } catch {
      // nicht kritisch
    }
  }

  private schedulePersist(state: RunState): void {
    if (this.shuttingDown || this.persistTimers.has(state.id)) return;
    this.persistTimers.set(
      state.id,
      setTimeout(() => {
        this.persistTimers.delete(state.id);
        this.persistNow(state);
      }, PERSIST_DELAY),
    );
  }

  private persistNow(state: RunState): void {
    try {
      mkdirSync(join(this.boardDir, "runs"), { recursive: true });
      writeFileSync(join(this.boardDir, "runs", `${state.id}.json`), `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // Speichern ist best effort
    }
  }

  /** Ausstehende Speicherungen sofort schreiben (beim Beenden) */
  flush(): void {
    for (const [id, timer] of this.persistTimers) {
      clearTimeout(timer);
      const run = this.runs.get(id);
      if (run) this.persistNow(run.state);
    }
    this.persistTimers.clear();
  }

  // ---------------------------------------------------------------- Workflows

  listWorkflows(): WorkflowInfo[] {
    const result: WorkflowInfo[] = [];
    // Dateinamen ohne Endung aus dem Repo; gleichnamige Beispiele werden ausgeblendet
    const repoNames = new Set<string>();
    const stem = (file: string) => file.replace(/\.(fabro|dot)$/, "");
    const scan = (dir: string, bundled: boolean) => {
      if (!existsSync(dir)) return;
      for (const file of readdirSync(dir).sort()) {
        if (!file.endsWith(".fabro") && !file.endsWith(".dot")) continue;
        if (bundled && repoNames.has(stem(file))) continue;
        if (!bundled) repoNames.add(stem(file));
        const path = join(dir, file);
        const load = loadWorkflowFile(path);
        const inputs = new Set<string>();
        if (load.workflow) {
          const texts = [str(load.workflow.attrs, "goal") ?? "", str(load.workflow.attrs, "model_stylesheet") ?? ""];
          for (const node of load.workflow.nodes.values()) texts.push(str(node.attrs, "prompt") ?? "", str(node.attrs, "script") ?? "");
          for (const t of texts) for (const p of placeholders(t)) if (p.startsWith("inputs.")) inputs.add(p.slice(7));
        }
        result.push({ path, name: load.workflow?.name ?? file, bundled, load, inputs: [...inputs] });
      }
    };
    scan(join(this.boardDir, "workflows"), false);
    scan(BUNDLED_WORKFLOWS, true);
    return result;
  }

  // ---------------------------------------------------------------- Runs anlegen und steuern

  async createRun(workflowPath: string, title: string, inputs: Record<string, string>): Promise<RunState> {
    const load = loadWorkflowFile(workflowPath);
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Workflow ungültig: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    const workflow = load.workflow;
    this.ensureBoardDirs();

    const id = shortId();
    const branch = `run/${id}`;
    let worktree = this.repo;
    let baseBranch = "main";
    if (!this.options.noGit) {
      if (!(await gitOps.hasCommits(this.repo))) throw new Error("Das Repo hat noch keinen Commit; bitte zuerst einen Ausgangs-Commit anlegen");
      baseBranch = await gitOps.currentBranch(this.repo);
      worktree = gitOps.worktreePathFor(this.repo, id);
      await gitOps.createWorktree(this.repo, worktree, branch, baseBranch);
    }

    const state = createRunState({
      id,
      title,
      workflow,
      workflowPath: resolve(workflowPath),
      repo: this.repo,
      repoName: this.repoName,
      worktree,
      branch,
      baseBranch,
      inputs,
    });
    const managed: ManagedRun = { state, log: [] };
    this.runs.set(id, managed);
    this.startRunner(managed, workflow);
    return state;
  }

  /** Kann dieser Run fortgesetzt werden? Gibt sonst den Grund zurück */
  resumeBlocker(id: string): string | undefined {
    const run = this.runs.get(id);
    if (!run) return "Run nicht gefunden";
    const s = run.state;
    if (s.status !== "interrupted" && s.status !== "cancelled") return "Nur unterbrochene oder abgebrochene Runs lassen sich fortsetzen";
    if (!s.currentNode) return "Der Run hat noch keinen Knoten erreicht";
    if (!this.options.noGit && !existsSync(s.worktree)) return `Der Worktree ${s.worktree} existiert nicht mehr`;
    if (!existsSync(s.workflowPath)) return `Die Workflow-Datei ${s.workflowPath} existiert nicht mehr`;
    return undefined;
  }

  /**
   * Unterbrochenen oder abgebrochenen Run am aktuellen Knoten fortsetzen. Der Workflow wird neu
   * geladen; Änderungen daran gelten also ab hier.
   */
  resume(id: string): void {
    const blocker = this.resumeBlocker(id);
    if (blocker) throw new Error(blocker);
    const run = this.runs.get(id)!;
    const load = loadWorkflowFile(run.state.workflowPath);
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Workflow ungültig: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    this.ensureBoardDirs();
    this.startRunner(run, load.workflow);
  }

  /** Runner für einen Run starten und mit Persistenz, Diff und Log verbinden */
  private startRunner(managed: ManagedRun, workflow: Workflow): void {
    const state = managed.state;
    const executors = this.options.executors?.(state) ?? createLocalExecutors({
      sessionDir: join(this.boardDir, "sessions"),
      ...(this.options.piCommand ? { piCommand: this.options.piCommand } : {}),
    });
    let lastHistoryLength = 0;
    const runner = new WorkflowRunner(workflow, state, executors, {
      onChange: (s) => {
        this.schedulePersist(s);
        if (s.history.length !== lastHistoryLength || s.finishedAt) {
          lastHistoryLength = s.history.length;
          void this.refreshDiff(s);
        }
        this.notify();
      },
      onLog: (entry) => this.appendLog(managed, entry),
    });
    managed.runner = runner;
    this.persistNow(state);
    this.notify();
    void runner.run().then((final) => {
      if (this.shuttingDown) return;
      this.persistNow(final);
      void this.refreshDiff(final);
      this.notify();
    });
  }

  /** Unterbrochene Runs, die sich fortsetzen lassen (für die Rückfrage beim Start) */
  resumable(): RunState[] {
    return this.list().filter((s) => s.status === "interrupted" && this.resumeBlocker(s.id) === undefined);
  }

  private appendLog(run: ManagedRun, entry: LogEntry): void {
    const last = run.log.at(-1);
    if (entry.append && last && last.kind === entry.kind && last.nodeId === entry.nodeId) {
      last.text += entry.text;
    } else {
      run.log.push({ ...entry, append: false });
      if (run.log.length > MAX_LOG) run.log.splice(0, run.log.length - MAX_LOG);
    }
    this.notify();
  }

  private async refreshDiff(state: RunState): Promise<void> {
    if (this.options.noGit || !existsSync(state.worktree)) return;
    try {
      state.diff = await gitOps.diffStat(state.worktree, state.baseBranch);
      this.notify();
    } catch {
      // Worktree evtl. schon entfernt
    }
  }

  answer(id: string, answer: QuestionAnswer): boolean {
    const run = this.runs.get(id);
    const pending = run?.state.pending;
    if (!run?.runner || !pending) return false;
    return run.runner.answer(pending.id, answer);
  }

  async steer(id: string, text: string, mode: "steer" | "followUp" = "steer"): Promise<boolean> {
    const runner = this.runs.get(id)?.runner;
    if (!runner) return false;
    return mode === "steer" ? runner.steer(text) : runner.followUp(text);
  }

  canSteer(id: string): boolean {
    return this.runs.get(id)?.runner?.canSteer() ?? false;
  }

  async cancel(id: string): Promise<void> {
    await this.runs.get(id)?.runner?.cancel();
  }

  /** Weicher Stopp: nach der laufenden Version aufhören */
  requestStop(id: string): boolean {
    const run = this.runs.get(id);
    if (!run?.runner || (run.state.status !== "running" && run.state.status !== "waiting")) return false;
    run.runner.requestStop();
    return true;
  }

  /** Zeitbudget ändern: absolut ("30m") oder relativ ("+15m", "-5m") */
  setBudget(id: string, spec: string): number {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run nicht gefunden");
    const m = /^\s*([+-]?)\s*(.+)$/.exec(spec);
    const amount = m ? parseDuration(m[2]) : undefined;
    if (amount === undefined) throw new Error(`"${spec}" ist keine Dauer (z. B. 30m, +15m, 1h)`);
    const sign = m![1];
    const current = run.state.budgetMs ?? 0;
    const next = Math.max(60_000, sign === "+" ? current + amount : sign === "-" ? current - amount : amount);
    if (run.runner && (run.state.status === "running" || run.state.status === "waiting")) run.runner.setBudget(next);
    else run.state.budgetMs = next;
    this.persistNow(run.state);
    this.notify();
    return next;
  }

  async diff(id: string): Promise<string> {
    const run = this.runs.get(id);
    if (!run) return "";
    if (this.options.noGit) return "(Demo: kein git)";
    if (!existsSync(run.state.worktree)) return "(Worktree existiert nicht mehr)";
    return gitOps.diffText(run.state.worktree, run.state.baseBranch);
  }

  /** Run-Branch in den Basis-Branch mergen und Worktree samt Branch entfernen */
  /**
   * Was beim Mergen übernommen wird: bei Runs mit Versionen die letzte veröffentlichte Version
   * (spätere, nicht veröffentlichte Arbeit bleibt außen vor), sonst der ganze Run-Branch.
   */
  mergeTarget(id: string): { ref: string; label: string } | undefined {
    const s = this.runs.get(id)?.state;
    if (!s) return undefined;
    const last = s.versions?.at(-1);
    return last ? { ref: last.tag, label: `v${last.n} (${last.tag})` } : { ref: s.branch, label: s.branch };
  }

  /** Mergen erlaubt? Erfolgreiche Runs immer, beendete Runs mit veröffentlichter Version auch */
  mergeBlocker(id: string): string | undefined {
    const s = this.runs.get(id)?.state;
    if (!s) return "Run nicht gefunden";
    if (s.status === "succeeded") return undefined;
    if (s.status === "running" || s.status === "waiting") return "Der Run läuft noch";
    if ((s.versions?.length ?? 0) > 0) return undefined;
    return "Nur erfolgreich beendete Runs oder Runs mit veröffentlichter Version können gemergt werden";
  }

  async merge(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run nicht gefunden");
    const s = run.state;
    const blocker = this.mergeBlocker(id);
    if (blocker) throw new Error(blocker);
    const target = this.mergeTarget(id)!;
    if (!this.options.noGit) {
      // ohne Versionen wird der ganze Branch übernommen, offene Änderungen also vorher committen
      if (!s.versions?.length && existsSync(s.worktree)) await gitOps.commitAll(s.worktree, `pi-board(${s.id}): Abschluss`);
      const what = s.versions?.length ? `, ${target.label}` : "";
      await gitOps.mergeRun(this.repo, target.ref, s.baseBranch, `pi-board: ${s.title} (${s.workflowName}, run ${s.id}${what})`);
      await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true);
    }
    s.merged = true;
    this.persistNow(s);
    this.runs.delete(id);
    this.notify();
  }

  /** Run verwerfen: Worktree und Branch löschen (nur für beendete Runs) */
  async discard(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) return;
    const s = run.state;
    if (s.status === "running" || s.status === "waiting") throw new Error("Laufende Runs zuerst abbrechen (x)");
    if (!this.options.noGit) {
      await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true);
      await gitOps.deleteTags(this.repo, `run/${s.id}/`).catch(() => []);
    }
    s.merged = true; // nicht mehr anzeigen
    this.persistNow(s);
    this.runs.delete(id);
    this.notify();
  }

  /** Beim Beenden: laufende Runs abbrechen und als unterbrochen speichern */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    const active = [...this.runs.values()].filter((r) => r.state.status === "running" || r.state.status === "waiting");
    await Promise.all(active.map((r) => r.runner?.cancel()));
    for (const r of this.runs.values()) {
      if (active.includes(r)) markInterrupted(r.state);
      this.persistNow(r.state);
    }
    this.unlock();
  }
}
