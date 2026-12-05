// Inhalte für Karten und Statuszeilen eines Runs.

import type { Column } from "../board/columns.ts";
import { remainingOf } from "../engine/runner.ts";
import type { RunState } from "../engine/types.ts";
import { c, formatDuration, formatRunCost, formatTokens } from "./draw.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinner(now: number): string {
  return SPINNER[Math.floor(now / 120) % SPINNER.length]!;
}

export const COLUMN_COLOR: Record<Column, (s: string) => string> = {
  working: c.blue,
  pending: c.orange,
  verify: c.green,
  merge: c.lightBlue,
};

export function elapsed(state: RunState, now: number): string {
  return formatDuration((state.finishedAt ?? now) - state.createdAt);
}

/** „v3 · 12m übrig“, „Stopp“ – leer, wenn der Run weder Versionen noch Budget hat */
export function deliveryBadge(state: RunState, now: number): string {
  const parts: string[] = [];
  const last = state.versions?.at(-1);
  if (last) parts.push(c.cyan(`v${last.n}`));
  const remaining = remainingOf(state, now);
  if (remaining !== undefined) {
    // kurz, damit es auf die Karte passt: ⏱12m, ⏱45s
    const short = remaining >= 60_000 ? `${Math.ceil(remaining / 60_000)}m` : `${Math.ceil(remaining / 1000)}s`;
    const text = remaining === 0 ? "Zeit um" : `⏱${short}`;
    parts.push(remaining === 0 ? c.red(text) : remaining < 5 * 60_000 ? c.orange(text) : c.gray(text));
  }
  if (state.stopRequested && (state.status === "running" || state.status === "waiting")) parts.push(c.orange("Stopp"));
  return parts.join(c.darkGray(" · "));
}

export function nodeBadge(state: RunState, now = Date.now()): string {
  const node = state.currentNode ?? "–";
  const visits = state.currentNode ? (state.visits[state.currentNode] ?? 0) : 0;
  const loop = visits > 1 ? ` ${c.orange(`⟳${visits}`)}` : "";
  const delivery = deliveryBadge(state, now);
  return `${c.gray(state.workflowName)} ${c.darkGray("›")} ${c.magenta(node)}${loop}${delivery ? ` ${c.darkGray("·")} ${delivery}` : ""}`;
}

export function lastCommandStage(state: RunState) {
  return [...state.history].reverse().find((s) => s.type === "command" && s.status !== "running");
}

/** Statuszeile einer Karte (eine Zeile, farbig) */
export function statusLine(state: RunState, now: number): string {
  switch (state.status) {
    case "waiting": {
      const kind = state.pending?.kind === "extension" ? "pi fragt" : "?";
      return c.orange(`${kind} ${state.pending?.title ?? "wartet auf Antwort"}`);
    }
    case "running": {
      if (state.currentType === "command") return c.yellow(`${spinner(now)} läuft: ${state.currentNode}`);
      const cmd = lastCommandStage(state);
      if (state.verifyStarted && cmd && cmd.status === "failed") {
        return c.red(`✗ ${cmd.nodeId}: ${cmd.summary ?? "failed"}`) + c.gray(` → ${state.currentNode}`);
      }
      const parts = [state.model ?? "pi", formatTokens(state.stats.tokens) + " tok", formatRunCost(state.stats)];
      return c.blue(spinner(now)) + " " + c.gray(parts.join(" · "));
    }
    case "succeeded": {
      const cmd = lastCommandStage(state);
      const checks = cmd ? (cmd.status === "succeeded" ? c.green(`✓ ${cmd.nodeId}`) : c.red(`✗ ${cmd.nodeId}`)) + " · " : "";
      return `${checks}${c.green("✓ mergebereit")}`;
    }
    case "failed": {
      const last = state.versions?.at(-1);
      if (last) return c.red("✗ fehlgeschlagen") + c.gray(` · v${last.n} mergebar`);
      // Scheiterte der Run an einem Command mit FAIL-Zeile, steht die auf der Karte (Details mit ⏎)
      const stage = state.history.at(-1);
      if (stage?.type === "command" && stage.status === "failed" && stage.summary && !/^exit \d+$/.test(stage.summary)) {
        return c.red(`✗ ${stage.summary}`);
      }
      return c.red(`✗ ${state.error ?? "fehlgeschlagen"}`);
    }
    case "cancelled":
      return c.gray("■ abgebrochen") + (state.versions?.length ? c.gray(` · v${state.versions.at(-1)!.n} mergebar`) : "");
    case "interrupted":
      return c.orange(`⚠ unterbrochen bei ${state.currentNode ?? "?"}`);
  }
}

export function diffText(state: RunState): string {
  if (!state.diff || (state.diff.added === 0 && state.diff.removed === 0)) return c.darkGray("±0");
  return `${c.green(`+${state.diff.added}`)} ${c.red(`-${state.diff.removed}`)}`;
}

/** Tastenhinweise einer Karte je nach Zustand */
export function cardHints(state: RunState, column: Column, compact: boolean): string {
  const k = (key: string, rest: string) => (compact ? c.gray(key) : `${c.gray("[")}${c.white(key)}${c.gray("]")}${c.gray(rest)}`);
  switch (column) {
    case "working":
      return [k("w", "atch"), k("s", "teer")].join(" ");
    case "pending":
      return c.orange(compact ? "a" : "[a]nswer");
    case "verify":
      return [k("w", "atch"), k("s", "teer")].join(" ");
    case "merge": {
      const versions = (state.versions?.length ?? 0) > 0;
      if (state.status === "succeeded") return [k("m", "erge"), k("d", "iscard")].join(" ");
      if (state.status === "interrupted" || state.status === "cancelled") {
        return [k("r", "esume"), ...(versions ? [k("m", "erge")] : []), k("d", "iscard")].join(" ");
      }
      return [...(versions ? [k("m", "erge")] : []), k("d", "iscard")].join(" ");
    }
  }
}
