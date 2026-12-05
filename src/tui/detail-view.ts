// Run-Detail: links der Ausführungspfad, rechts die gewählte Stage.

import type { RunState, StageRecord } from "../engine/types.ts";
import { columnFor } from "../board/columns.ts";
import { remainingOf } from "../engine/runner.ts";
import { COLUMN_COLOR, diffText, elapsed, spinner, statusLine } from "./cards.ts";
import { box, c, fit, formatDuration, formatRunCost, formatTokens, sanitize, spread, wrapText } from "./draw.ts";

export interface DetailModel {
  run: RunState;
  stageIndex: number;
  scroll: number;
  /** Knoten des Workflows, die noch nie besucht wurden */
  unvisited: string[];
  now: number;
}

const TYPE_SHORT: Record<string, string> = {
  start: "start",
  exit: "exit",
  agent: "agent",
  prompt: "prompt",
  command: "cmd",
  human: "human",
  conditional: "cond",
};

export function stageIcon(stage: StageRecord, now: number): string {
  switch (stage.status) {
    case "succeeded":
      return c.green("✓");
    case "partially_succeeded":
      return c.yellow("◐");
    case "failed":
      return c.red("✗");
    case "skipped":
      return c.gray("↷");
    case "running":
      return c.blue(spinner(now));
    case "waiting":
      return c.orange("?");
    case "cancelled":
      return c.gray("■");
  }
}

function stageDuration(stage: StageRecord, now: number): string {
  return formatDuration((stage.endedAt ?? now) - stage.startedAt);
}

function stageDetails(run: RunState, stage: StageRecord | undefined, width: number, now: number): string[] {
  if (!stage) return [c.gray("Noch keine Stage.")];
  const lines: string[] = [];
  const kv = (k: string, v: string) => lines.push(`${c.gray(fit(k, 10))} ${v}`);
  lines.push(c.bold(c.white(`${stage.label}`)) + c.gray(`  (${stage.nodeId})`));
  kv("Typ", stage.type);
  kv("Status", `${stageIcon(stage, now)} ${stage.status}${stage.summary && stage.type !== "human" ? c.gray(` – ${stage.summary}`) : ""}`);
  kv("Besuch", String(stage.visit) + (stage.attempts && stage.attempts > 1 ? c.orange(` · Versuch ${stage.attempts}`) : ""));
  kv("Dauer", stageDuration(stage, now));
  if (stage.model) kv("Modell", stage.model);
  if (stage.route) kv("Route", `${stage.route}${stage.next ? c.gray(` → ${stage.next}`) : ""}`);
  if (stage.error) kv("Fehler", c.red(stage.error));

  const isLast = run.history.at(-1) === stage;
  let body: string | undefined;
  let heading = "";
  if (stage.type === "agent" || stage.type === "prompt") {
    const text = run.context[`response.${stage.nodeId}`];
    if (typeof text === "string") {
      body = text;
      heading = "Letzte Antwort";
    }
  } else if (stage.type === "command") {
    const later = run.history.slice(run.history.indexOf(stage) + 1).some((s) => s.type === "command");
    const out = run.context["command.output"];
    if (!later && typeof out === "string") {
      body = out;
      heading = "Ausgabe (Ende)";
    }
  } else if (stage.type === "human") {
    // Antwort dieses Besuchs (der Kontext enthält nur die letzte Antwort des Gates)
    const note = stage.summary ? / – „(.*)“$/s.exec(stage.summary) : null;
    if (stage.summary && stage.status !== "waiting") {
      body = note ? `${stage.summary.slice(0, note.index)}\n\nNotiz: ${note[1]}` : stage.summary;
      heading = "Antwort";
    }
    if (isLast && run.pending) {
      body = run.pending.title;
      heading = "Offene Frage (a = antworten)";
    }
  }
  if (body !== undefined) {
    lines.push("", c.gray(heading));
    let wrapped = wrapText(sanitize(body), width);
    if (stage.type === "command") wrapped = wrapped.slice(-200);
    lines.push(...wrapped);
  }
  return lines;
}

export function renderDetail(model: DetailModel, width: number, height: number): string[] {
  const { run, now } = model;
  const col = columnFor(run);
  const out: string[] = [];
  out.push(spread(` ${c.gray("← Board")}   ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.bold(c.white(run.title))}`, c.gray(`${run.branch} · ${run.workflowName} `), width));
  out.push(
    fit(
      ` ${COLUMN_COLOR[col]("●")} ${statusLine(run, now)}   ${c.gray(`${elapsed(run, now)} · ${formatTokens(run.stats.tokens)} tok · ${formatRunCost(run.stats)} ·`)} ${diffText(run)}`,
      width,
    ),
  );

  const bodyHeight = height - out.length - 1;
  const leftWidth = Math.min(44, Math.max(30, Math.floor(width * 0.34)));
  const rightWidth = width - leftWidth - 1;

  // Linke Spalte: Pfad
  const pathLines: string[] = [];
  const summaryWidth = Math.max(6, leftWidth - 2 - 2 - 15 - 7 - 1);
  run.history.forEach((stage, i) => {
    const selected = i === model.stageIndex;
    // Gate-Antworten mit Notiz: Label ohne Notiz, dafür ✎ am Ende
    let summary = stage.summary ? c.gray(fit(stage.summary, summaryWidth)) : c.gray(stageDuration(stage, now));
    const note = stage.type === "human" && stage.summary ? / – „.*“$/.exec(stage.summary) : null;
    if (note && stage.summary) {
      const label = stage.summary.slice(0, note.index);
      summary = `${c.gray(fit(label, summaryWidth - 2))} ${c.orange("✎")}`;
    }
    const text = `${stageIcon(stage, now)} ${fit(stage.nodeId, 14)} ${c.gray(fit(TYPE_SHORT[stage.type] ?? stage.type, 6))} ${summary}`;
    pathLines.push(selected ? c.selBg(fit(`${c.white("▶")}${text}`, leftWidth - 2)) : ` ${text}`);
  });
  if (model.unvisited.length > 0) {
    pathLines.push("", c.darkGray(" nicht besucht:"));
    for (const id of model.unvisited) pathLines.push(c.darkGray(` ○ ${id}`));
  }
  pathLines.push("", c.gray(` ${run.history.length} Stages · ${Object.values(run.visits).filter((v) => v > 1).length} Schleifen`));
  // Auswahl sichtbar halten
  const leftInner = bodyHeight - 2;
  const leftOffset = Math.max(0, model.stageIndex - leftInner + 3);
  const left = box(pathLines.slice(leftOffset), leftWidth, { border: c.darkGray, title: c.white("Pfad") }, bodyHeight);

  // Rechte Spalte: Stage-Details, scrollbar
  const stage = run.history[model.stageIndex];
  const delivery: string[] = [];
  if (run.budgetMs !== undefined) {
    const remaining = remainingOf(run, now) ?? 0;
    delivery.push(`${c.gray(fit("Budget", 10))} ${formatDuration(run.budgetMs - remaining)} von ${formatDuration(run.budgetMs)}${remaining === 0 ? c.red(" · Zeit um") : c.gray(` · ${formatDuration(remaining)} übrig`)}${run.stopRequested ? c.orange(" · Stopp angefordert") : ""}`);
  }
  for (const v of run.versions ?? []) {
    delivery.push(`${c.gray(fit(v === run.versions![0] ? "Versionen" : "", 10))} ${c.cyan(`v${v.n}`)} ${c.gray(v.commit.slice(0, 7))} ${c.gray(`nach ${formatDuration(v.elapsedMs)} · ${v.nodeId} · ${v.tag}`)}`);
  }
  const info = [
    `${c.gray(fit("Ziel", 10))} ${run.goal}`,
    `${c.gray(fit("Worktree", 10))} ${run.worktree}`,
    ...delivery,
    "",
    ...stageDetails(run, stage, rightWidth - 2, now),
  ];
  const wrappedInfo = info.flatMap((l) => wrapText(l, rightWidth - 2));
  const rightInner = bodyHeight - 2;
  const maxScroll = Math.max(0, wrappedInfo.length - rightInner);
  const scroll = Math.min(model.scroll, maxScroll);
  const right = box(wrappedInfo.slice(scroll, scroll + rightInner), rightWidth, {
    border: c.darkGray,
    title: c.white(`Stage ${stage ? stage.nodeId : ""}`),
    ...(maxScroll > 0 ? { footer: c.gray(`${scroll + 1}-${Math.min(wrappedInfo.length, scroll + rightInner)}/${wrappedInfo.length}`) } : {}),
  }, bodyHeight);

  for (let i = 0; i < bodyHeight; i++) out.push(`${left[i] ?? ""} ${right[i] ?? ""}`);
  out.push(fit(c.gray(" ↑↓ Stage  PgUp/PgDn scrollen  w watch  s steer  a answer  D diff  m merge  r resume  f fertig  b budget  x abort  esc zurück"), width));
  return out.slice(0, height).map((l) => fit(l, width));
}
