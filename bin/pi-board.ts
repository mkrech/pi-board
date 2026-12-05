#!/usr/bin/env node
// pi-board: Kanban-TUI, die Fabro-Workflows (DOT) mit dem pi coding agent ausführt.

import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProcessTerminal, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { LockError } from "../src/board/lock.ts";
import { checkTemplate, detectStack } from "../src/board/check-template.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { createDemoManager } from "../src/demo.ts";
import { repoRoot } from "../src/exec/git.ts";
import { BoardApp } from "../src/tui/app.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

const HELP = `pi-board – Fabro-Workflows mit pi auf einem Kanban-Board ausführen

Verwendung:
  pi-board [repo]            Board für ein git-Repo öffnen (Standard: aktuelles Verzeichnis)
  pi-board --demo            Board mit simulierten Runs (ohne pi, ohne Tokens)
  pi-board check <datei…>    Workflow-Dateien prüfen
  pi-board init [repo]       Beispiel-Workflows nach .board/workflows/ kopieren, Vorlage .board/check.sh anlegen

Optionen:
  --pi <kommando>            pi-Kommando (Standard: pi, oder PI_BOARD_PI)
  -h, --help                 diese Hilfe
`;

function check(files: string[]): number {
  if (files.length === 0) {
    console.error("Bitte mindestens eine Workflow-Datei angeben.");
    return 2;
  }
  let failed = false;
  for (const file of files) {
    const { workflow, diagnostics } = loadWorkflowFile(file);
    const errors = diagnostics.filter((d) => d.level === "error");
    const status = errors.length > 0 ? "✗" : "✓";
    const summary = workflow ? `${workflow.name}, ${workflow.nodes.size} Knoten, ${workflow.edges.length} Kanten` : "nicht lesbar";
    console.log(`${status} ${file} (${summary})`);
    for (const d of diagnostics) console.log(`  ${d.level === "error" ? "Fehler" : "Warnung"}${d.line ? ` Z.${d.line}` : ""}: ${d.message}`);
    if (errors.length > 0) failed = true;
  }
  return failed ? 1 : 0;
}

async function init(repoArg: string | undefined): Promise<number> {
  const repo = await repoRoot(resolve(repoArg ?? process.cwd()));
  const target = join(repo, ".board", "workflows");
  mkdirSync(target, { recursive: true });
  // rekursiv, damit Prompt-Dateien (prompts/…) mitkommen; vorhandene Dateien bleiben unangetastet
  const copyTree = (src: string, dest: string) => {
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copyTree(from, to);
      } else if (existsSync(to)) {
        console.log(`  übersprungen (existiert): ${to}`);
      } else {
        copyFileSync(from, to);
        console.log(`  angelegt: ${to}`);
      }
    }
  };
  copyTree(BUNDLED_WORKFLOWS, target);

  // Vorlage für die Checks; eine vorhandene check.sh bleibt unangetastet
  const checkFile = join(repo, ".board", "check.sh");
  if (existsSync(checkFile)) {
    console.log(`  übersprungen (existiert): ${checkFile}`);
  } else {
    const stack = detectStack(repo);
    writeFileSync(checkFile, checkTemplate(stack), { mode: 0o755 });
    console.log(`  angelegt: ${checkFile} (Vorlage für ${stack === "unknown" ? "unbekannten Stack" : stack})`);
  }
  console.log("Checks: .board/check.sh prüfen, anpassen und committen. Ohne die Datei schlagen die Checks fehl (Ausnahme: npm test bei package.json).");
  return 0;
}

async function runTui(manager: RunManager, demo: boolean): Promise<void> {
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    await manager.shutdown().catch(() => {});
    tui.stop();
    process.exit(0);
  };
  const app = new BoardApp({ manager, tui, terminal, demo, onQuit: () => void quit() });
  tui.setLayoutRoot(new VStack([{ component: app, basis: 0, grow: 1, minSize: 1 }]));
  tui.setFocus(app);
  if (!demo) app.offerResume();
  manager.subscribe(() => tui.requestRender());
  setInterval(() => tui.requestRender(), 200).unref();
  process.on("SIGTERM", () => void quit());
  process.on("SIGHUP", () => void quit());
  tui.start();
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  const piIdx = args.indexOf("--pi");
  let piCommand: string | undefined;
  if (piIdx !== -1) {
    piCommand = args[piIdx + 1];
    args.splice(piIdx, 2);
  }
  if (args[0] === "check") return check(args.slice(1));
  if (args[0] === "init") return init(args[1]);

  if (args.includes("--demo")) {
    await runTui(createDemoManager(), true);
    return -1;
  }

  let repo: string;
  try {
    repo = await repoRoot(resolve(args[0] ?? process.cwd()));
  } catch {
    console.error(`Kein git-Repo: ${resolve(args[0] ?? process.cwd())}\nTipp: git init && git commit --allow-empty -m init, oder pi-board --demo`);
    return 1;
  }
  const manager = new RunManager({ repo, ...(piCommand ? { piCommand } : {}) });
  try {
    const tookOver = manager.lock();
    if (tookOver) console.error(`Hinweis: verwaiste Sperre von PID ${tookOver.pid} übernommen.`);
  } catch (err) {
    if (err instanceof LockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  // Sperre auch bei unerwartetem Ende freigeben (Absturz, process.exit)
  process.on("exit", () => manager.unlock());
  manager.loadPersisted();
  await runTui(manager, false);
  return -1;
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
