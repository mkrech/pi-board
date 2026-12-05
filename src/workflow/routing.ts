// Routing-Direktiven aus Agent-Antworten (Fabro output_schema="routing").
// Gesucht wird das letzte balancierte JSON-Objekt mit mindestens einem bekannten Feld.

export type Outcome = "succeeded" | "failed" | "partially_succeeded" | "skipped";

export const OUTCOMES: readonly Outcome[] = ["succeeded", "failed", "partially_succeeded", "skipped"];

export interface RoutingDirective {
  outcome?: Outcome;
  preferred_next_label?: string;
  failure_reason?: string;
  suggested_next_ids?: string[];
  context_updates?: Record<string, unknown>;
}

const ROUTING_FIELDS = ["outcome", "preferred_next_label", "failure_reason", "suggested_next_ids", "context_updates"];

/** Alle balancierten {...}-Abschnitte (Strings werden beachtet), in Reihenfolge ihres Endes */
export function findJsonObjects(text: string): string[] {
  const found: string[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && stack.length > 0) {
      inString = true;
    } else if (ch === "{") {
      stack.push(i);
    } else if (ch === "}" && stack.length > 0) {
      const start = stack.pop()!;
      found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

export interface DirectiveResult {
  directive?: RoutingDirective;
  /** Fehler, wenn ein Objekt mit Routing-Feldern gefunden wurde, aber falsch typisiert ist */
  error?: string;
}

export function validateDirective(obj: Record<string, unknown>): string | undefined {
  if (obj.outcome !== undefined && !OUTCOMES.includes(obj.outcome as Outcome)) {
    return `outcome muss einer von ${OUTCOMES.join(", ")} sein`;
  }
  for (const key of ["preferred_next_label", "failure_reason"]) {
    if (obj[key] !== undefined && typeof obj[key] !== "string") return `${key} muss ein String sein`;
  }
  if (obj.suggested_next_ids !== undefined) {
    if (!Array.isArray(obj.suggested_next_ids) || obj.suggested_next_ids.some((x) => typeof x !== "string")) {
      return "suggested_next_ids muss ein Array aus Strings sein";
    }
  }
  if (obj.context_updates !== undefined) {
    const cu = obj.context_updates;
    if (typeof cu !== "object" || cu === null || Array.isArray(cu)) return "context_updates muss ein Objekt sein";
  }
  return undefined;
}

export function extractDirective(text: string): DirectiveResult {
  const candidates = findJsonObjects(text);
  for (let k = candidates.length - 1; k >= 0; k--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidates[k]!);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (!ROUTING_FIELDS.some((f) => f in obj)) continue;
    const error = validateDirective(obj);
    if (error) return { error };
    const directive: RoutingDirective = {};
    for (const f of ROUTING_FIELDS) {
      if (obj[f] !== undefined) (directive as Record<string, unknown>)[f] = obj[f];
    }
    return { directive };
  }
  return {};
}
