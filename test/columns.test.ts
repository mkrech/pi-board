import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { columnFor } from "../src/board/columns.ts";
import type { Phase, RunState } from "../src/engine/types.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";

function state(over: { status?: RunState["status"]; currentType?: string; currentPhase?: Phase; verifyStarted?: boolean }): RunState {
  return { status: "running", verifyStarted: false, ...over } as RunState;
}

describe("Spaltenzuordnung", () => {
  it("ohne phase wie bisher: Command und Conditional in Verify, Agenten in Working bis zur Verify-Phase", () => {
    assert.equal(columnFor(state({ currentType: "agent" })), "working");
    assert.equal(columnFor(state({ currentType: "command" })), "verify");
    assert.equal(columnFor(state({ currentType: "conditional" })), "verify");
    assert.equal(columnFor(state({ currentType: "agent", verifyStarted: true })), "verify");
  });

  it("phase geht vor dem Knotentyp", () => {
    assert.equal(columnFor(state({ currentType: "command", currentPhase: "plan" })), "working", "Baseline-Check vor der Planung");
    assert.equal(columnFor(state({ currentType: "agent", currentPhase: "plan", verifyStarted: true })), "working");
    assert.equal(columnFor(state({ currentType: "agent", currentPhase: "verify" })), "verify");
    assert.equal(columnFor(state({ currentType: "command", currentPhase: "work" })), "working");
    assert.equal(columnFor(state({ currentType: "agent", currentPhase: "work", verifyStarted: true })), "verify");
  });

  it("Status geht vor phase: wartend in Pending, fertig in Merge", () => {
    assert.equal(columnFor(state({ status: "waiting", currentPhase: "plan" })), "pending");
    assert.equal(columnFor(state({ status: "succeeded", currentPhase: "verify" })), "merge");
  });

  it("unbekannte phase ist ein Fehler im Workflow", () => {
    const { diagnostics } = loadWorkflowSource(`digraph X {
      start [shape=Mdiamond]
      exit  [shape=Msquare]
      a [prompt="x", phase="review"]
      start -> a -> exit
    }`);
    assert.ok(diagnostics.some((d) => d.level === "error" && /Unbekannte phase "review"/.test(d.message)));
  });
});
