import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { checkTemplate, detectStack, type Stack } from "../src/board/check-template.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-board-check-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

/** Vorlage in einem Repo ausführen; liefert den Exit-Code */
function run(dir: string, stack: Stack, env: Record<string, string> = {}): number {
  writeFileSync(join(dir, "check.sh"), checkTemplate(stack));
  const { PI_BOARD_ALLOW_NO_TESTS: _, ...base } = process.env;
  return spawnSync("/bin/sh", ["check.sh"], { cwd: dir, env: { ...base, ...env }, encoding: "utf8" }).status ?? -1;
}

const PASSING = "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n";
const FAILING = "import unittest\nclass T(unittest.TestCase):\n    def test_rot(self):\n        self.fail('rot')\n";

describe("check.sh-Vorlagen", () => {
  it("erkennt den Stack", () => {
    assert.equal(detectStack(repo({ "package.json": "{}", "uv.lock": "" })), "node");
    assert.equal(detectStack(repo({ "uv.lock": "", "pyproject.toml": "" })), "python-uv");
    assert.equal(detectStack(repo({ "pyproject.toml": "" })), "python");
    assert.equal(detectStack(repo({ "test_calc.py": "" })), "python");
    assert.equal(detectStack(repo({ "Cargo.toml": "" })), "rust");
    assert.equal(detectStack(repo({ "go.mod": "" })), "go");
    assert.equal(detectStack(repo({ "README.md": "" })), "unknown");
  });

  it("jede Vorlage ist ein sh-Skript mit set -e und nennt die Konvention", () => {
    for (const stack of ["node", "python-uv", "python", "rust", "go", "unknown"] as const) {
      const text = checkTemplate(stack);
      assert.match(text, /^#!\/bin\/sh\n/, stack);
      assert.match(text, /\nset -e\n/, stack);
      assert.match(text, /PI_BOARD_ALLOW_NO_TESTS=1/, stack);
    }
  });

  it("unbekannter Stack schlägt fehl, bis die Vorlage angepasst ist", () => {
    assert.equal(run(repo({}), "unknown"), 1);
  });

  const hasPytest = spawnSync("python3", ["-c", "import pytest"]).status === 0;
  it("Python: grün mit Tests, rot bei rotem Test, rot ohne Tests außer mit PI_BOARD_ALLOW_NO_TESTS=1", { skip: hasPytest && "pytest installiert, die Vorlage nähme pytest" }, () => {
    assert.equal(run(repo({ "tests/test_a.py": PASSING }), "python"), 0);
    assert.equal(run(repo({ "test_a.py": PASSING }), "python"), 0, "Tests im Wurzelverzeichnis");
    assert.equal(run(repo({ "tests/test_a.py": FAILING }), "python"), 1);
    const empty = repo({ "tests/__init__.py": "" });
    assert.equal(run(empty, "python"), 1);
    assert.equal(run(empty, "python", { PI_BOARD_ALLOW_NO_TESTS: "1" }), 0);
  });
});
