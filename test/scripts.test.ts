// Mitgelieferte Shell-Skripte (examples/workflows/scripts) und script="@datei" im Loader.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile, loadWorkflowSource } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function dir(files: Record<string, string> = {}): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-scripts-")));
  roots.push(d);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(d, name, ".."), { recursive: true });
    writeFileSync(join(d, name), text);
  }
  return d;
}

async function run(script: string, cwd: string, env: Record<string, string> = {}) {
  const text = readFileSync(join(BUNDLED_WORKFLOWS, "scripts", script), "utf8");
  return runShell({ cwd, script: text, language: "shell", env, signal: new AbortController().signal, onOutput: () => {} });
}

/** check.sh, die ohne Tests rot ist, außer PI_BOARD_ALLOW_NO_TESTS=1 */
const STRICT = 'if [ "$PI_BOARD_ALLOW_NO_TESTS" = 1 ]; then echo erlaubt; exit 0; fi; echo "keine Tests"; exit 1\n';

describe("scripts/check.sh", () => {
  it("ruft .board/check.sh auf und übernimmt deren Exit-Code", async () => {
    assert.equal((await run("check.sh", dir({ ".board/check.sh": "echo gut\n" }))).exitCode, 0);
    assert.equal((await run("check.sh", dir({ ".board/check.sh": "exit 3\n" }))).exitCode, 3);
  });

  it("ist rot ohne Check und ohne package.json, mit FAIL-Zeile", async () => {
    const r = await run("check.sh", dir());
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: Kein Check konfiguriert/m);
  });

  it("setzt PI_BOARD_ALLOW_NO_TESTS nicht (verify verlangt Tests)", async () => {
    assert.equal((await run("check.sh", dir({ ".board/check.sh": STRICT }))).exitCode, 1);
  });
});

describe("script=\"@datei\" im Loader", () => {
  it("lädt das Skript relativ zur Workflow-Datei", () => {
    const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "quick.fabro"));
    assert.deepEqual(diagnostics, []);
    assert.equal(str(workflow!.nodes.get("checks")!.attrs, "script"), readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "check.sh"), "utf8"));
  });

  it("meldet eine fehlende Skript-Datei als Fehler", () => {
    const d = dir();
    const { diagnostics } = loadWorkflowSource(
      `digraph X { start [shape=Mdiamond] exit [shape=Msquare] c [shape=parallelogram, script="@scripts/fehlt.sh"] start -> c -> exit }`,
      join(d, "x.fabro"),
    );
    assert.ok(diagnostics.some((x) => x.level === "error" && /"c": Datei @scripts\/fehlt\.sh nicht gefunden/.test(x.message)));
  });
});
