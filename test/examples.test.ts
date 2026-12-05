import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

describe("bundled workflows", () => {
  const files = readdirSync(BUNDLED_WORKFLOWS).filter((f) => f.endsWith(".fabro"));
  it("exist", () => assert.ok(files.length >= 3));
  for (const file of files) {
    it(`${file} is valid without errors or warnings`, () => {
      const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, file));
      assert.ok(workflow);
      assert.deepEqual(diagnostics, []);
    });
  }
});
