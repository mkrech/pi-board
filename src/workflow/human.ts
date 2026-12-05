// Human-Gates: Optionen aus den Kanten-Labels, Tastenkürzel wie bei Fabro.
// Formate: "[A] Approve", "A) Approve", "A - Approve".

import { type Workflow, type WorkflowEdge, outgoing, str } from "./model.ts";

export interface GateOption {
  /** Tastenkürzel in Großbuchstaben, falls vorhanden */
  key?: string;
  /** Label ohne Kürzel */
  text: string;
  /** vollständiges Kanten-Label */
  label: string;
  to: string;
}

export interface Gate {
  question: string;
  options: GateOption[];
  /** Ziel der freeform-Kante, falls vorhanden */
  freeformTo?: string;
  questionType: string;
}

const ACCELERATOR_RES = [/^\[(\w)\]\s*(.*)$/, /^(\w)\)\s*(.*)$/, /^(\w)\s+-\s+(.*)$/];

export function parseAccelerator(label: string): { key?: string; text: string } {
  const trimmed = label.trim();
  for (const re of ACCELERATOR_RES) {
    const m = re.exec(trimmed);
    if (m) return { key: m[1]!.toUpperCase(), text: m[2]!.trim() };
  }
  return { text: trimmed };
}

/** Normalisiert Labels für den Vergleich: Kürzel weg, getrimmt, klein */
export function normalizeLabel(label: string): string {
  return parseAccelerator(label).text.toLowerCase();
}

export function buildGate(workflow: Workflow, nodeId: string): Gate {
  const node = workflow.nodes.get(nodeId);
  const edges = outgoing(workflow, nodeId);
  const options: GateOption[] = [];
  let freeformTo: string | undefined;
  for (const edge of edges) {
    if (edge.freeform) {
      freeformTo = edge.to;
      continue;
    }
    if (edge.conditionText) continue; // z. B. outcome=failed für Timeouts
    const label = edge.label ?? edge.to;
    const { key, text } = parseAccelerator(label);
    options.push({ ...(key ? { key } : {}), text, label, to: edge.to });
  }
  const explicitType = node ? str(node.attrs, "question_type") : undefined;
  const questionType = explicitType ?? (options.length === 0 && freeformTo ? "freeform" : "multiple_choice");
  const gate: Gate = { question: node?.label ?? nodeId, options, questionType };
  if (freeformTo) gate.freeformTo = freeformTo;
  return gate;
}

/** Findet eine Option zu einer Eingabe: Kürzel oder Label-Text (ohne Groß-/Kleinschreibung) */
export function matchOption(gate: Gate, input: string): GateOption | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  return (
    gate.options.find((o) => o.key === upper) ??
    gate.options.find((o) => o.text.toLowerCase() === trimmed.toLowerCase()) ??
    gate.options.find((o) => o.label.toLowerCase() === trimmed.toLowerCase())
  );
}

export function edgeMatchesLabel(edge: WorkflowEdge, preferred: string): boolean {
  if (edge.label === undefined) return false;
  return normalizeLabel(edge.label) === normalizeLabel(preferred);
}
