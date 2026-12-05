// Zuordnung eines Runs zu einer Board-Spalte, abgeleitet aus seinem Zustand (nicht aus dem Graph).

import type { RunState } from "../engine/types.ts";

export type Column = "working" | "pending" | "verify" | "merge";

export const COLUMNS: { id: Column; title: string }[] = [
  { id: "working", title: "Working" },
  { id: "pending", title: "Pending" },
  { id: "verify", title: "Verify" },
  { id: "merge", title: "Merge" },
];

export function columnFor(state: RunState): Column {
  switch (state.status) {
    case "waiting":
      return "pending";
    case "running": {
      // Knoten mit phase-Attribut: plan steht immer in Working, verify in Verify,
      // work in Working, bis die Verify-Phase einmal begonnen hat
      switch (state.currentPhase) {
        case "plan":
          return "working";
        case "verify":
          return "verify";
        case "work":
          return state.verifyStarted ? "verify" : "working";
      }
      const type = state.currentType;
      if (type === "command" || type === "conditional") return "verify";
      return state.verifyStarted ? "verify" : "working";
    }
    default:
      // succeeded, failed, cancelled, interrupted: fertig, bereit zum Mergen oder Aufräumen
      return "merge";
  }
}

/** Sortierung innerhalb einer Spalte: wartende zuerst nach Alter, sonst neueste Aktivität oben */
export function sortRuns(runs: RunState[]): RunState[] {
  return [...runs].sort((a, b) => {
    if (a.status === "waiting" && b.status === "waiting") return (a.pending?.createdAt ?? 0) - (b.pending?.createdAt ?? 0);
    return b.updatedAt - a.updatedAt;
  });
}
