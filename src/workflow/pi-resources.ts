// Welche pi-Ressourcen (Extensions, Skills, MCP) ein LLM-Knoten bekommt. pi-board-eigene Attribute,
// kein Fabro-Standard:
//
//   pi.extensions = "all" | "none" | "<pfad>, builtin:<name>, …"
//   pi.skills     = "all" | "none" | "<pfad>, …"
//   pi.mcp        = true | false
//
// Reihenfolge: Knoten-Attribut, dann Graph-Attribut, sonst "all" bzw. true (pi-Standard).
// Listen ersetzen die automatische Suche: nur die genannten Einträge werden geladen.

import type { Attrs } from "../dot/parse.ts";
import { bool, str } from "./model.ts";

export type ResourceSelection = "all" | "none" | string[];

export interface PiResources {
  extensions: ResourceSelection;
  skills: ResourceSelection;
  mcp: boolean;
}

export const PI_RESOURCE_ATTRS = ["pi.extensions", "pi.skills", "pi.mcp"] as const;

export function parseSelection(value: string | undefined): ResourceSelection | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "none") return "none";
  if (trimmed === "all") return "all";
  return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
}

export function resolvePiResources(node: Attrs, graph: Attrs): PiResources {
  const pick = (key: string) => parseSelection(str(node, key) ?? str(graph, key));
  return {
    extensions: pick("pi.extensions") ?? "all",
    skills: pick("pi.skills") ?? "all",
    mcp: bool(node, "pi.mcp") ?? bool(graph, "pi.mcp") ?? true,
  };
}

/** pi-Kommandozeilenargumente für eine Auswahl */
export function piResourceArgs(r: PiResources): string[] {
  const args: string[] = [];
  if (r.extensions !== "all") {
    args.push("--no-extensions");
    if (Array.isArray(r.extensions)) for (const e of r.extensions) args.push("-e", e);
  }
  if (r.skills !== "all") {
    args.push("--no-skills");
    if (Array.isArray(r.skills)) for (const s of r.skills) args.push("--skill", s);
  }
  if (!r.mcp) args.push("--no-mcp");
  return args;
}

/** Kurzform für Log und Detailansicht, leer bei pi-Standard */
export function describePiResources(r: PiResources): string {
  const part = (label: string, s: ResourceSelection) => (s === "all" ? "" : `${label}: ${s === "none" ? "keine" : s.join(", ")}`);
  return [part("Extensions", r.extensions), part("Skills", r.skills), r.mcp ? "" : "ohne MCP"].filter(Boolean).join(" · ");
}
