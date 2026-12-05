// Human gates: options from the edge labels, shortcut keys as in Fabro.
// Formate: "[A] Approve", "A) Approve", "A - Approve".

import { type Workflow, type WorkflowEdge, outgoing, str } from "./model.ts";

export interface GateOption {
  /** Shortcut key in uppercase, if present */
  key?: string;
  /** Label without the shortcut */
  text: string;
  /** Full edge label */
  label: string;
  to: string;
}

export interface Gate {
  question: string;
  options: GateOption[];
  /** Target of the freeform edge, if present */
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

/** Normalizes labels for comparison: shortcut removed, trimmed, lowercase */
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
    if (edge.conditionText) continue; // e.g. outcome=failed for timeouts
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

/** Finds the option for an input: shortcut or label text (case-insensitive) */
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
