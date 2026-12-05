// Watch: Live-Stream eines Runs (Text, Tools, Commands) mit Steer-Eingabe.

import type { LogEntry, RunState } from "../engine/types.ts";
import { statusLine } from "./cards.ts";
import { c, fit, sanitize, spread, wrapText } from "./draw.ts";

export interface WatchModel {
  run: RunState;
  log: LogEntry[];
  /** Zeilen vom Ende aus nach oben gescrollt; 0 = folgt dem Ende */
  scrollBack: number;
  inputLine: string;
  mode: "steer" | "followUp";
  canSteer: boolean;
  now: number;
}

export function formatLog(log: LogEntry[], width: number): string[] {
  const out: string[] = [];
  let lastNode = "";
  for (const entry of log) {
    if (entry.nodeId && entry.nodeId !== lastNode) {
      lastNode = entry.nodeId;
      out.push("", c.magenta(`── ${entry.nodeId} ${"─".repeat(Math.max(0, width - entry.nodeId.length - 4))}`));
    }
    const text = sanitize(entry.text);
    switch (entry.kind) {
      case "text":
        if (text.trim()) out.push(...wrapText(text.trim(), width).map((l) => c.white(l)));
        break;
      case "thinking": {
        const lines = wrapText(text.trim(), width - 2);
        const tail = lines.length > 4 ? [`… ${lines.length - 4} Zeilen Denken`, ...lines.slice(-4)] : lines;
        out.push(...tail.map((l) => c.dim(c.italic(`  ${l}`))));
        break;
      }
      case "tool":
        out.push(c.cyan(fit(`▸ ${text}`, width)));
        break;
      case "tool_end":
        out.push(c.gray(fit(`  ${text}`, width)));
        break;
      case "command":
        out.push(...wrapText(text.replace(/\n$/, ""), width).map((l) => (l.startsWith("$ ") ? c.yellow(l) : c.gray(l))));
        break;
      case "user":
        out.push(c.magenta(fit(text, width)));
        break;
      case "error":
        out.push(...wrapText(text, width).map((l) => c.red(l)));
        break;
      case "info":
        out.push(c.gray(fit(`• ${text}`, width)));
        break;
    }
  }
  return out;
}

export function renderWatch(model: WatchModel, width: number, height: number): string[] {
  const { run } = model;
  const out: string[] = [];
  out.push(spread(` ${c.gray("←")} ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.white(run.title)} ${c.darkGray("·")} ${c.magenta(run.currentNode ?? "")}`, statusLine(run, model.now) + " ", width));
  out.push(c.darkGray("─".repeat(width)));

  const inputHeight = 3;
  const bodyHeight = height - out.length - inputHeight;
  const lines = formatLog(model.log, width - 2).map((l) => ` ${l}`);
  if (lines.length === 0) lines.push(c.gray(" Noch keine Ausgabe. Ausgaben erscheinen, sobald pi arbeitet."));
  const maxBack = Math.max(0, lines.length - bodyHeight);
  const back = Math.min(model.scrollBack, maxBack);
  const end = lines.length - back;
  const visible = lines.slice(Math.max(0, end - bodyHeight), end);
  while (visible.length < bodyHeight) visible.push("");
  out.push(...visible);

  out.push(c.darkGray("─".repeat(width)));
  const label = model.mode === "steer" ? "steer ›" : "follow-up ›";
  if (model.canSteer) {
    out.push(fit(` ${c.magenta(label)} ${model.inputLine}`, width));
  } else {
    out.push(fit(c.gray(" (Steuern nur während Agent- und Prompt-Stages möglich)"), width));
  }
  const scrollInfo = back > 0 ? c.orange(` ↑${back} Zeilen – End folgt wieder dem Ende `) : "";
  out.push(
    spread(
      c.gray(" ⏎ senden  tab steer/follow-up  ↑↓ PgUp PgDn scrollen  ctrl+x abort  esc zurück"),
      scrollInfo,
      width,
    ),
  );
  return out.slice(0, height).map((l) => fit(l, width));
}
