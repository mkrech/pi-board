import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

describe("mitgelieferte Workflows", () => {
  const files = readdirSync(BUNDLED_WORKFLOWS).filter((f) => f.endsWith(".fabro"));
  it("gibt es", () => assert.ok(files.length >= 3));
  for (const file of files) {
    it(`${file} ist ohne Fehler und Warnungen gültig`, () => {
      const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, file));
      assert.ok(workflow);
      assert.deepEqual(diagnostics, []);
    });
  }
});
