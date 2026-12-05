// Prüft die echte pi-Anbindung über RPC mit einem kurzen Prompt (verbraucht wenige Tokens).
//   node scripts/pi-smoke.ts [agent|prompt]

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSession } from "../src/exec/pi-rpc.ts";

//   node scripts/pi-smoke.ts prompt --no-extensions --no-skills   (weitere pi-Argumente)
const kind = (process.argv[2] ?? "prompt") as "agent" | "prompt";
const resourceArgs = process.argv.slice(3);
const dir = mkdtempSync(join(tmpdir(), "pi-board-smoke-"));
const started = Date.now();
const session = await PiSession.open(
  {
    runId: "smoke",
    nodeId: "smoke",
    kind,
    cwd: dir,
    sessionName: "pi-board smoke",
    ...(resourceArgs.length > 0 ? { resourceArgs } : {}),
    onLog: (e) => {
      if (e.kind !== "text" && e.kind !== "thinking") console.log(`[${e.kind}] ${e.text}`);
    },
    onStats: (s) => console.log(`[stats] ${s.tokens} tok, $${s.cost.toFixed(4)}`),
    onUiRequest: async (r) => {
      console.log(`[ui] ${r.method}: ${r.title}`);
      return { cancelled: true };
    },
  },
  join(dir, "sessions"),
);
console.log(`pi gestartet nach ${Date.now() - started} ms`);
const prompt =
  kind === "agent"
    ? 'Lege die Datei hello.txt mit dem Inhalt "hi" an und antworte dann mit {"outcome": "succeeded"}.'
    : 'Antworte nur mit diesem JSON und sonst nichts: {"outcome": "succeeded", "preferred_next_label": "Approve"}';
const result = await session.prompt(prompt);
console.log(`Antwort (${Date.now() - started} ms, aborted=${result.aborted}):\n${result.text}`);
await session.close();
console.log(`geschlossen, Verzeichnis ${dir}`);
process.exit(0);
