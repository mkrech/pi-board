// Kontext-Präambel für LLM-Stages ohne fidelity="full" (neue pi-Session).
// Fabro unterscheidet compact, summary:high|medium|low und truncate. pi-board v1 baut für alle
// summary-Stufen dieselbe kompakte Präambel; truncate enthält nur Ziel und Run-ID.

import type { RunState } from "./types.ts";

const HIDDEN_PREFIXES = ["internal.", "current", "graph.", "thread.", "response.", "command.output", "last_response"];

function clip(text: string, max: number, fromEnd = false): string {
  if (text.length <= max) return text;
  return fromEnd ? `…${text.slice(text.length - max)}` : `${text.slice(0, max)}…`;
}

function formatValue(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return clip(s.replace(/\s+/g, " "), 300);
}

export function buildPreamble(state: RunState, fidelity: string): string {
  const lines: string[] = [];
  lines.push(`## Kontext aus dem bisherigen Lauf (pi-board, Workflow ${state.workflowName}, Run ${state.id})`);
  lines.push(`Ziel: ${state.goal}`);
  if (fidelity === "truncate") return lines.join("\n");
  lines.push(`Arbeitsverzeichnis: eigener git-Worktree auf Branch ${state.branch} (Basis: ${state.baseBranch})`);

  const done = state.history.filter((s) => s.status !== "running" && s.status !== "waiting");
  if (done.length > 0) {
    lines.push("", "Bisherige Stages:");
    for (const stage of done) {
      const extra = stage.summary ? ` – ${stage.summary}` : "";
      lines.push(`- ${stage.nodeId} (${stage.type}): ${stage.status}${extra}`);
    }
  }

  const ctx = Object.entries(state.context).filter(([k]) => !HIDDEN_PREFIXES.some((p) => k.startsWith(p)));
  if (ctx.length > 0) {
    lines.push("", "Kontext:");
    for (const [key, value] of ctx) lines.push(`- ${key}: ${formatValue(value)}`);
  }

  // Letzte LLM-Antwort und letzte Command-Ausgabe, damit Folge-Stages darauf aufbauen können
  const lastLlm = [...done].reverse().find((s) => s.type === "agent" || s.type === "prompt");
  const lastResponse = lastLlm ? state.context[`response.${lastLlm.nodeId}`] : undefined;
  if (typeof lastResponse === "string" && lastResponse.trim()) {
    lines.push("", `Letzte Antwort von ${lastLlm!.nodeId}:`, "```", clip(lastResponse.trim(), 4000), "```");
  }
  const lastCommand = [...done].reverse().find((s) => s.type === "command");
  const commandOutput = state.context["command.output"];
  if (lastCommand && typeof commandOutput === "string" && commandOutput.trim()) {
    lines.push("", `Ausgabe von ${lastCommand.nodeId} (${lastCommand.summary ?? lastCommand.status}, Ende):`, "```", clip(commandOutput.trim(), 3000, true), "```");
  }
  return lines.join("\n");
}

/**
 * Für fortgesetzte Thread-Sessions (fidelity="full"): was seit der letzten Stage dieses Threads
 * passiert ist, z. B. fehlgeschlagene Checks oder Antworten am Human-Gate. Ohne diesen Block
 * wüsste ein Fix-Knoten im Thread nichts von der Ausgabe des Command-Knotens dazwischen.
 */
export function buildDelta(state: RunState, sinceIndex: number, currentIndex: number): string | undefined {
  const between = state.history.slice(sinceIndex, currentIndex);
  if (between.length === 0) return undefined;
  const lines = ["## Neu seit deiner letzten Stage"];
  for (const stage of between) {
    const extra = stage.summary ? ` – ${stage.summary}` : "";
    lines.push(`- ${stage.nodeId} (${stage.type}): ${stage.status}${extra}`);
  }
  const lastCommand = [...between].reverse().find((s) => s.type === "command");
  const output = state.context["command.output"];
  if (lastCommand && typeof output === "string" && output.trim()) {
    lines.push("", `Ausgabe von ${lastCommand.nodeId} (Ende):`, "```", clip(output.trim(), 3000, true), "```");
  }
  const lastOther = [...between].reverse().find((s) => s.type === "agent" || s.type === "prompt");
  const response = lastOther ? state.context[`response.${lastOther.nodeId}`] : undefined;
  if (typeof response === "string" && response.trim()) {
    lines.push("", `Antwort von ${lastOther!.nodeId}:`, "```", clip(response.trim(), 3000), "```");
  }
  return lines.join("\n");
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, "");
}

/**
 * Zeitbudget, Versionen und Stopp-Wunsch als kurzer Block für jeden LLM-Prompt.
 * Undefined, wenn der Run weder ein Budget noch Versionen hat.
 */
export function budgetStatus(state: RunState, elapsedMs: number, usesVersions: boolean): string | undefined {
  const versions = state.versions ?? [];
  if (state.budgetMs === undefined && !usesVersions && !state.stopRequested) return undefined;
  const lines = ["## Stand der Lieferung"];
  if (state.budgetMs !== undefined) {
    const remaining = Math.max(0, state.budgetMs - elapsedMs);
    lines.push(`- Zeitbudget: ${minutes(remaining)} von ${minutes(state.budgetMs)} Min übrig`);
    if (remaining === 0) lines.push("- Das Budget ist aufgebraucht: nichts Neues beginnen, nur die laufende Version sauber abschließen.");
    else if (remaining < 5 * 60_000) lines.push("- Wenig Zeit übrig: nur noch eine kleine, sichere Verbesserung angehen.");
  }
  if (versions.length > 0) {
    const last = versions.at(-1)!;
    lines.push(`- Veröffentlichte Versionen: ${versions.map((v) => `v${v.n}`).join(", ")} (zuletzt v${last.n}, ${last.commit.slice(0, 7)})`);
  } else if (usesVersions) {
    lines.push("- Noch keine Version veröffentlicht: liefere zuerst eine kleine, lauffähige v1.");
  }
  if (state.stopRequested) lines.push("- Stopp angefordert: diese Version abschließen, danach endet der Lauf.");
  return lines.join("\n");
}

export function routingContract(labels: string[], nodeIds: string[]): string {
  const lines = [
    "## Routing",
    "Beende deine letzte Antwort mit genau einem JSON-Objekt (als letztes Objekt im Text) mit mindestens einem dieser Felder:",
    '- "outcome": "succeeded" | "failed" | "partially_succeeded" | "skipped"',
    '- "preferred_next_label": Label der gewünschten nächsten Kante',
    '- "suggested_next_ids": Liste von Knoten-IDs in Wunschreihenfolge',
    '- "failure_reason": Begründung bei "failed"',
    '- "context_updates": Objekt mit Werten für den Run-Kontext',
  ];
  if (labels.length > 0) lines.push(`Mögliche Labels: ${labels.map((l) => JSON.stringify(l)).join(", ")}`);
  if (nodeIds.length > 0) lines.push(`Mögliche nächste Knoten: ${nodeIds.join(", ")}`);
  lines.push('Beispiel: {"outcome": "succeeded", "preferred_next_label": "Approve"}');
  return lines.join("\n");
}
