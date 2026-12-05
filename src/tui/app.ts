// Die TUI-Anwendung: eine Komponente, die je nach Ansicht Board, Detail, Watch oder Diff zeichnet
// und Dialoge darüberlegt. Gerendert wird mit pi-tui im Alternate Screen.

import { Input, type Component, type Focusable, type Terminal, type TUI, matchesKey } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { COLUMNS } from "../board/columns.ts";
import type { RunManager } from "../board/manager.ts";
import { loadWorkflowFile } from "../workflow/load.ts";
import { type BoardModel, groupRuns, renderBoard } from "./board-view.ts";
import { renderDetail } from "./detail-view.ts";
import { ConfirmDialog, type Dialog, InputDialog, NewRunDialog, QuestionDialog } from "./dialogs.ts";
import { c, fit, overlay, sanitize, spread, wrapText } from "./draw.ts";
import { renderWatch } from "./watch-view.ts";

type View =
  | { kind: "board" }
  | { kind: "detail"; runId: string; stageIndex: number; scroll: number; follow: boolean }
  | { kind: "watch"; runId: string; scrollBack: number; mode: "steer" | "followUp" }
  | { kind: "diff"; runId: string; lines: string[]; scroll: number };

export interface AppOptions {
  manager: RunManager;
  tui: TUI;
  terminal: Terminal;
  demo: boolean;
  onQuit: () => void;
}

export class BoardApp implements Component, Focusable {
  focused = false;
  private readonly manager: RunManager;
  private readonly tui: TUI;
  private readonly terminal: Terminal;
  private readonly demo: boolean;
  private readonly onQuit: () => void;
  private view: View = { kind: "board" };
  private dialog: Dialog | undefined;
  private selectedId: string | undefined;
  private selectedColumn = 0;
  private filter = "";
  private filterActive = false;
  private navigated = false;
  private readonly steerInput = new Input({ prompt: "" });
  private message: { text: string; level: "info" | "error"; until: number } | undefined;

  constructor(options: AppOptions) {
    this.manager = options.manager;
    this.tui = options.tui;
    this.terminal = options.terminal;
    this.demo = options.demo;
    this.onQuit = options.onQuit;
    this.steerInput.focused = true;
  }

  invalidate(): void {}

  private notify(text: string, level: "info" | "error" = "info"): void {
    this.message = { text, level, until: Date.now() + (level === "error" ? 8000 : 4000) };
    this.tui.requestRender();
  }

  private async attempt(action: () => Promise<unknown>, success?: string): Promise<void> {
    try {
      await action();
      if (success) this.notify(success);
    } catch (err) {
      this.notify((err as Error).message, "error");
    }
    this.tui.requestRender();
  }

  // ---------------------------------------------------------------- Auswahl auf dem Board

  private grouped() {
    return groupRuns(this.manager.list(), this.filter);
  }

  /** Auswahl gültig halten (Runs wandern zwischen Spalten) */
  private syncSelection(): void {
    const grouped = this.grouped();
    // Beim Start die erste nicht leere Spalte wählen, solange der Nutzer noch nicht navigiert hat
    if (!this.navigated && !this.selectedId) {
      const first = COLUMNS.findIndex((col) => grouped[col.id].length > 0);
      if (first !== -1) this.selectedColumn = first;
    }
    if (this.selectedId) {
      const colIndex = COLUMNS.findIndex((col) => grouped[col.id].some((r) => r.id === this.selectedId));
      if (colIndex !== -1) {
        this.selectedColumn = colIndex;
        return;
      }
      this.selectedId = undefined;
    }
    const runs = grouped[COLUMNS[this.selectedColumn]!.id];
    if (runs.length > 0) this.selectedId = runs[0]!.id;
  }

  private moveColumn(dir: number): void {
    this.navigated = true;
    const grouped = this.grouped();
    const currentRow = Math.max(0, grouped[COLUMNS[this.selectedColumn]!.id].findIndex((r) => r.id === this.selectedId));
    this.selectedColumn = Math.max(0, Math.min(COLUMNS.length - 1, this.selectedColumn + dir));
    const runs = grouped[COLUMNS[this.selectedColumn]!.id];
    this.selectedId = runs[Math.min(currentRow, runs.length - 1)]?.id;
  }

  private moveRow(dir: number): void {
    this.navigated = true;
    const runs = this.grouped()[COLUMNS[this.selectedColumn]!.id];
    if (runs.length === 0) return;
    const idx = runs.findIndex((r) => r.id === this.selectedId);
    this.selectedId = runs[Math.max(0, Math.min(runs.length - 1, (idx === -1 ? 0 : idx) + dir))]!.id;
  }

  private currentRunId(): string | undefined {
    if (this.view.kind === "board") return this.selectedId;
    return this.view.runId;
  }

  // ---------------------------------------------------------------- Aktionen

  private openNewRun(): void {
    const workflows = this.manager.listWorkflows();
    const dialog: NewRunDialog = new NewRunDialog(
      workflows,
      (req) => {
        void (async () => {
          try {
            const state = await this.manager.createRun(req.workflowPath, req.title, req.inputs);
            this.dialog = undefined;
            this.selectedId = state.id;
            this.selectedColumn = 0;
            this.notify(`Run ${state.id} gestartet: ${state.title}`);
          } catch (err) {
            dialog.setError((err as Error).message);
          }
          this.tui.requestRender();
        })();
      },
      () => {
        this.dialog = undefined;
      },
    );
    this.dialog = dialog;
  }

  private openAnswer(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (!run.pending) {
      this.notify("Dieser Run wartet gerade auf keine Antwort");
      return;
    }
    const question = run.pending;
    this.dialog = new QuestionDialog(
      run,
      question,
      (answer) => {
        this.dialog = undefined;
        if (!this.manager.answer(run.id, answer)) this.notify("Die Frage ist nicht mehr offen", "error");
        this.tui.requestRender();
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private openWatch(runId: string | undefined): void {
    if (!runId || !this.manager.get(runId)) return;
    this.view = { kind: "watch", runId, scrollBack: 0, mode: "steer" };
    this.steerInput.setValue("");
  }

  private openDetail(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    this.view = { kind: "detail", runId: run.id, stageIndex: Math.max(0, run.history.length - 1), scroll: 0, follow: true };
  }

  private async openDiff(runId: string | undefined): Promise<void> {
    if (!runId) return;
    await this.attempt(async () => {
      const text = await this.manager.diff(runId);
      const lines = sanitize(text || "(keine Änderungen)").split("\n");
      this.view = { kind: "diff", runId, lines, scroll: 0 };
    });
  }

  private confirmMerge(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    const blocker = this.manager.mergeBlocker(run.id);
    if (blocker) {
      this.notify(blocker, "error");
      return;
    }
    const target = this.manager.mergeTarget(run.id)!;
    const note = run.versions?.length
      ? ` Übernommen wird die letzte veröffentlichte Version ${target.label}; spätere, nicht veröffentlichte Änderungen nicht.`
      : "";
    this.dialog = new ConfirmDialog(
      "Mergen",
      `${target.label} mit --no-ff in ${run.baseBranch} mergen und den Worktree ${run.worktree} entfernen?${note}`,
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(() => this.manager.merge(run.id), `${target.label} in ${run.baseBranch} gemergt`);
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private confirmDiscard(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (run.status === "running" || run.status === "waiting") {
      this.notify("Laufende Runs zuerst mit x abbrechen", "error");
      return;
    }
    this.dialog = new ConfirmDialog(
      "Verwerfen",
      `Run ${run.id} verwerfen? Worktree ${run.worktree} und Branch ${run.branch} werden gelöscht. Das lässt sich nicht rückgängig machen.`,
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(() => this.manager.discard(run.id), `Run ${run.id} verworfen`);
      },
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  private confirmAbort(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run || (run.status !== "running" && run.status !== "waiting")) return;
    this.dialog = new ConfirmDialog(
      "Abbrechen",
      `Run ${run.id} (${run.title}) abbrechen? pi wird gestoppt, der Worktree bleibt erhalten.`,
      () => {
        this.dialog = undefined;
        void this.attempt(() => this.manager.cancel(run.id), `Run ${run.id} abgebrochen`);
      },
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  private resumeRun(runId: string | undefined): void {
    if (!runId) return;
    const run = this.manager.get(runId)?.state;
    if (!run) return;
    const blocker = this.manager.resumeBlocker(runId);
    if (blocker) {
      this.notify(blocker, "error");
      return;
    }
    void this.attempt(async () => this.manager.resume(runId), `Run ${runId} fortgesetzt bei ${run.currentNode}`);
  }

  /** Weicher Stopp: laufende Version noch fertig machen */
  private finishAfterVersion(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (run.stopRequested) {
      this.notify("Stopp ist schon angefordert");
      return;
    }
    if (!this.manager.requestStop(run.id)) {
      this.notify("Der Run läuft nicht", "error");
      return;
    }
    this.notify(`Run ${run.id}: Stopp nach der laufenden Version angefordert (sofort abbrechen: x)`);
  }

  private editBudget(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    const current = run.budgetMs !== undefined ? `${Math.round(run.budgetMs / 60_000)}m` : "kein Budget";
    this.dialog = new InputDialog(
      "Zeitbudget",
      `Aktuell: ${current}. Neues Gesamtbudget (z. B. 45m, 2h) oder Änderung (+15m, -5m):`,
      run.budgetMs !== undefined ? "+15m" : "30m",
      (value) => {
        try {
          const ms = this.manager.setBudget(run.id, value);
          this.dialog = undefined;
          this.notify(`Run ${run.id}: Budget ${Math.round(ms / 60_000)} Min`);
          return undefined;
        } catch (err) {
          return (err as Error).message;
        }
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  /** Beim Start: unterbrochene Runs zum Fortsetzen anbieten */
  offerResume(): void {
    const runs = this.manager.resumable();
    if (runs.length === 0) return;
    const list = runs.map((r) => `• ${r.id} ${r.title.slice(0, 50)} (bei ${r.currentNode})`).join("\n");
    this.dialog = new ConfirmDialog(
      "Unterbrochene Runs",
      `${runs.length} Run(s) wurden beim letzten Beenden unterbrochen:\n${list}\n\nJetzt fortsetzen? Einzeln geht es später mit r auf der Karte.`,
      () => {
        this.dialog = undefined;
        for (const r of runs) {
          try {
            this.manager.resume(r.id);
          } catch (err) {
            this.notify(`${r.id}: ${(err as Error).message}`, "error");
          }
        }
        this.tui.requestRender();
      },
      () => {
        this.dialog = undefined;
        this.tui.requestRender();
      },
    );
    this.tui.requestRender();
  }

  private confirmQuit(): void {
    const active = this.manager.list().filter((r) => r.status === "running" || r.status === "waiting").length;
    if (active === 0) {
      this.onQuit();
      return;
    }
    this.dialog = new ConfirmDialog(
      "Beenden",
      `${active} Run(s) laufen noch. Beim Beenden werden sie abgebrochen und als unterbrochen gespeichert. Worktrees bleiben erhalten.`,
      () => this.onQuit(),
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  // ---------------------------------------------------------------- Eingabe

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.confirmQuit();
      this.tui.requestRender();
      return;
    }
    if (this.dialog) {
      this.dialog.handleInput(data);
      this.tui.requestRender();
      return;
    }
    switch (this.view.kind) {
      case "board":
        this.handleBoardInput(data);
        break;
      case "detail":
        this.handleDetailInput(data, this.view);
        break;
      case "watch":
        this.handleWatchInput(data, this.view);
        break;
      case "diff":
        this.handleDiffInput(data, this.view);
        break;
    }
    this.tui.requestRender();
  }

  private handleCommonRunKeys(data: string, runId: string | undefined): boolean {
    switch (data) {
      case "w":
        this.openWatch(runId);
        return true;
      case "s":
        this.openWatch(runId);
        return true;
      case "a":
        this.openAnswer(runId);
        return true;
      case "m":
        this.confirmMerge(runId);
        return true;
      case "d":
        this.confirmDiscard(runId);
        return true;
      case "x":
        this.confirmAbort(runId);
        return true;
      case "r":
        this.resumeRun(runId);
        return true;
      case "f":
        this.finishAfterVersion(runId);
        return true;
      case "b":
        this.editBudget(runId);
        return true;
      case "D":
        void this.openDiff(runId);
        return true;
    }
    return false;
  }

  private handleBoardInput(data: string): void {
    if (this.filterActive) {
      if (matchesKey(data, "escape")) {
        this.filterActive = false;
        this.filter = "";
      } else if (matchesKey(data, "enter")) {
        this.filterActive = false;
      } else if (matchesKey(data, "backspace")) {
        this.filter = this.filter.slice(0, -1);
      } else if (data.length === 1 && data >= " ") {
        this.filter += data;
      }
      this.syncSelection();
      return;
    }
    if (matchesKey(data, "left") || data === "h") this.moveColumn(-1);
    else if (matchesKey(data, "right") || data === "l") this.moveColumn(1);
    else if (matchesKey(data, "up") || data === "k") this.moveRow(-1);
    else if (matchesKey(data, "down") || data === "j") this.moveRow(1);
    else if (matchesKey(data, "enter")) this.openDetail(this.selectedId);
    else if (data === "n") this.openNewRun();
    else if (data === "/") this.filterActive = true;
    else if (matchesKey(data, "escape")) this.filter = "";
    else if (data === "q") this.confirmQuit();
    else this.handleCommonRunKeys(data, this.selectedId);
  }

  private handleDetailInput(data: string, view: Extract<View, { kind: "detail" }>): void {
    const run = this.manager.get(view.runId)?.state;
    if (!run) {
      this.view = { kind: "board" };
      return;
    }
    if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
      this.view = { kind: "board" };
      this.selectedId = view.runId;
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      view.stageIndex = Math.max(0, view.stageIndex - 1);
      view.scroll = 0;
      view.follow = false;
    } else if (matchesKey(data, "down") || data === "j") {
      view.stageIndex = Math.min(run.history.length - 1, view.stageIndex + 1);
      view.scroll = 0;
      view.follow = view.stageIndex === run.history.length - 1;
    } else if (matchesKey(data, "pageDown")) view.scroll += 10;
    else if (matchesKey(data, "pageUp")) view.scroll = Math.max(0, view.scroll - 10);
    else this.handleCommonRunKeys(data, view.runId);
  }

  private handleWatchInput(data: string, view: Extract<View, { kind: "watch" }>): void {
    if (matchesKey(data, "escape")) {
      this.view = { kind: "board" };
      this.selectedId = view.runId;
      return;
    }
    if (matchesKey(data, "ctrl+x")) {
      this.confirmAbort(view.runId);
      return;
    }
    if (matchesKey(data, "tab")) {
      view.mode = view.mode === "steer" ? "followUp" : "steer";
      return;
    }
    if (matchesKey(data, "up")) view.scrollBack += 1;
    else if (matchesKey(data, "down")) view.scrollBack = Math.max(0, view.scrollBack - 1);
    else if (matchesKey(data, "pageUp")) view.scrollBack += 15;
    else if (matchesKey(data, "pageDown")) view.scrollBack = Math.max(0, view.scrollBack - 15);
    else if (matchesKey(data, "end")) view.scrollBack = 0;
    else if (matchesKey(data, "enter")) {
      const text = this.steerInput.getValue().trim();
      if (!text) return;
      if (!this.manager.canSteer(view.runId)) {
        this.notify("Gerade läuft keine Agent-Stage, die man steuern kann", "error");
        return;
      }
      this.steerInput.setValue("");
      const label = view.mode === "steer" ? "Steer" : "Follow-up";
      void this.attempt(() => this.manager.steer(view.runId, text, view.mode), `${label} gesendet`);
    } else {
      this.steerInput.handleInput(data);
    }
  }

  private handleDiffInput(data: string, view: Extract<View, { kind: "diff" }>): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.view = { kind: "board" };
      this.selectedId = view.runId;
      return;
    }
    const page = Math.max(1, this.terminal.rows - 4);
    if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
    else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
    else if (matchesKey(data, "pageUp")) view.scroll = Math.max(0, view.scroll - page);
    else if (matchesKey(data, "pageDown") || data === " ") view.scroll += page;
    else if (matchesKey(data, "home") || data === "g") view.scroll = 0;
    else if (matchesKey(data, "end") || data === "G") view.scroll = view.lines.length;
  }

  // ---------------------------------------------------------------- Zeichnen

  render(width: number): string[] {
    const height = Math.max(10, this.terminal.rows);
    const now = Date.now();
    let lines: string[];
    switch (this.view.kind) {
      case "board": {
        this.syncSelection();
        const model: BoardModel = {
          runs: this.manager.list(),
          selectedColumn: this.selectedColumn,
          filter: this.filter,
          filterActive: this.filterActive,
          repoLabel: this.demo ? "simulierte Runs, kein pi, keine Tokens" : this.manager.repo.replace(homedir(), "~"),
          now,
          demo: this.demo,
          ...(this.selectedId ? { selectedId: this.selectedId } : {}),
        };
        lines = renderBoard(model, width, height);
        break;
      }
      case "detail": {
        const managed = this.manager.get(this.view.runId);
        if (!managed) {
          this.view = { kind: "board" };
          return this.render(width);
        }
        if (this.view.follow) this.view.stageIndex = Math.max(0, managed.state.history.length - 1);
        lines = renderDetail(
          { run: managed.state, stageIndex: this.view.stageIndex, scroll: this.view.scroll, unvisited: this.unvisited(managed.state.workflowPath, managed.state.visits), now },
          width,
          height,
        );
        break;
      }
      case "watch": {
        const managed = this.manager.get(this.view.runId);
        if (!managed) {
          this.view = { kind: "board" };
          return this.render(width);
        }
        lines = renderWatch(
          {
            run: managed.state,
            log: managed.log,
            scrollBack: this.view.scrollBack,
            inputLine: this.steerInput.render(Math.max(1, width - 14))[0] ?? "",
            mode: this.view.mode,
            canSteer: this.manager.canSteer(this.view.runId),
            now,
          },
          width,
          height,
        );
        break;
      }
      case "diff":
        lines = this.renderDiff(this.view, width, height);
        break;
    }

    if (this.message && this.message.until > now) {
      const color = this.message.level === "error" ? c.red : c.green;
      lines[lines.length - 1] = fit(color(` ${this.message.level === "error" ? "✗" : "✓"} ${this.message.text}`), width);
    } else {
      this.message = undefined;
    }

    if (this.dialog) lines = overlay(lines, this.dialog.render(width, height), width);
    return lines.slice(0, height);
  }

  private unvisitedCache = new Map<string, string[]>();

  private unvisited(workflowPath: string, visits: Record<string, number>): string[] {
    let ids = this.unvisitedCache.get(workflowPath);
    if (!ids) {
      const wf = loadWorkflowFile(workflowPath).workflow;
      ids = wf ? [...wf.nodes.keys()] : [];
      this.unvisitedCache.set(workflowPath, ids);
    }
    return ids.filter((id) => !visits[id]);
  }

  private renderDiff(view: Extract<View, { kind: "diff" }>, width: number, height: number): string[] {
    const run = this.manager.get(view.runId)?.state;
    const out: string[] = [];
    out.push(spread(` ${c.gray("←")} Diff ${c.cyan(run?.branch ?? "")} ${c.gray(`gegen ${run?.baseBranch ?? ""}`)}`, c.gray(`${view.lines.length} Zeilen `), width));
    out.push(c.darkGray("─".repeat(width)));
    const body = height - 3;
    const wrapped = view.lines.flatMap((l) => (l === "" ? [""] : wrapText(l, width - 1)));
    view.scroll = Math.min(view.scroll, Math.max(0, wrapped.length - body));
    for (const line of wrapped.slice(view.scroll, view.scroll + body)) {
      const colored = line.startsWith("+") && !line.startsWith("+++")
        ? c.green(line)
        : line.startsWith("-") && !line.startsWith("---")
          ? c.red(line)
          : line.startsWith("@@")
            ? c.cyan(line)
            : line.startsWith("diff ") || line.startsWith("index ")
              ? c.bold(c.white(line))
              : line;
      out.push(fit(` ${colored}`, width));
    }
    while (out.length < height - 1) out.push("");
    out.push(fit(c.gray(" ↑↓ PgUp PgDn scrollen  g/G Anfang/Ende  esc zurück"), width));
    return out.map((l) => fit(l, width));
  }
}
