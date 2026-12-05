// Vorlagen für .board/check.sh, abhängig vom erkannten Stack des Repos.
// Die Workflows rufen nur noch .board/check.sh auf; was ein Projekt prüft, gehört ins Repo.
// Konvention: ohne gefundene Tests schlägt der Check fehl, außer PI_BOARD_ALLOW_NO_TESTS=1
// (create-plan prüft neue Checks so auf dem noch leeren Stand).

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type Stack = "node" | "python-uv" | "python" | "rust" | "go" | "unknown";

export function detectStack(repo: string): Stack {
  const has = (name: string) => existsSync(join(repo, name));
  if (has("package.json")) return "node";
  if (has("uv.lock")) return "python-uv";
  if (has("pyproject.toml") || has("setup.py") || has("requirements.txt") || hasTestPy(repo)) return "python";
  if (has("Cargo.toml")) return "rust";
  if (has("go.mod")) return "go";
  return "unknown";
}

function hasTestPy(repo: string): boolean {
  try {
    return readdirSync(repo).some((f) => /^test_.*\.py$/.test(f));
  } catch {
    return false;
  }
}

const HEADER = `#!/bin/sh
# Checks für pi-board-Runs (läuft im Worktree des Runs). Anpassen und committen.
# Konvention: schlägt fehl, wenn Tests fehlschlagen oder keine Tests gefunden werden;
# mit PI_BOARD_ALLOW_NO_TESTS=1 (Prüfung in create-plan) sind fehlende Tests erlaubt.
set -e
`;

/** Gemeinsamer Teil für Python: pytest, falls installiert, sonst unittest; leere Testmenge erkennen */
function python(py: string, prepare: string): string {
  return `${HEADER}${prepare}
if ${py} -c 'import pytest' 2>/dev/null; then
  set +e; ${py} -m pytest -q; rc=$?; set -e
  # pytest: Exit 5 = keine Tests gefunden
  if [ $rc = 5 ] && [ "\${PI_BOARD_ALLOW_NO_TESTS:-0}" = 1 ]; then exit 0; fi
  exit $rc
fi
dir=.
if [ -d tests ]; then dir=tests; fi
set +e; out=$(${py} -m unittest discover -s "$dir" -v 2>&1); rc=$?; set -e
printf '%s\\n' "$out"
if printf '%s\\n' "$out" | grep -q '^Ran 0 tests'; then
  if [ "\${PI_BOARD_ALLOW_NO_TESTS:-0}" = 1 ]; then exit 0; fi
  echo "FAIL: keine Tests gefunden"
  exit 1
fi
exit $rc
`;
}

export function checkTemplate(stack: Stack): string {
  switch (stack) {
    case "node":
      return `${HEADER}npm test
`;
    case "python-uv":
      return python("uv run python", "uv sync --locked");
    case "python":
      return python("python3", "");
    case "rust":
      return `${HEADER}cargo build --all-targets
cargo test
`;
    case "go":
      return `${HEADER}go vet ./...
go test ./...
`;
    case "unknown":
      return `${HEADER}echo "Kein Stack erkannt: .board/check.sh anpassen (Build, Lint, Tests)"
exit 1
`;
  }
}
