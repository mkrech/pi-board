// Kantenauswahl nach Abschluss eines Knotens, Reihenfolge wie bei Fabro:
// 1. Bedingungen, die zutreffen (höchstes weight, dann kleinste Ziel-ID)
// 2. preferred_label (Label-Vergleich ohne Kürzel)
// 3. suggested_next_ids (erste ID mit passender Kante)
// 4. Failure-Policy bei failed: route -> weiter, exit -> Ende, succeed -> als succeeded neu wählen
// 5. Kanten ohne Bedingung (höchstes weight, dann kleinste Ziel-ID); nicht für gescheiterte Human-Gates
// 6. Retry-Ziel bei failed: Knoten retry_target, fallback_retry_target, dann Graph-Werte

import { evaluateCondition } from "./condition.ts";
import { edgeMatchesLabel } from "./human.ts";
import { type OnFailure, type Workflow, type WorkflowEdge, outgoing, str } from "./model.ts";
import type { Outcome } from "./routing.ts";

export interface StageOutcome {
  status: Outcome;
  preferredLabel?: string;
  suggestedNextIds?: string[];
  failureReason?: string;
}

export interface Selection {
  /** nächster Knoten; fehlt, wenn der Lauf hier endet */
  next?: string;
  edge?: WorkflowEdge;
  /** endgültiger Status (bei on_failure=succeed hochgestuft) */
  status: Outcome;
  reason: string;
}

function pickBest(edges: WorkflowEdge[]): WorkflowEdge | undefined {
  return [...edges].sort((a, b) => b.weight - a.weight || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0))[0];
}

export function effectiveOnFailure(workflow: Workflow, nodeId: string): OnFailure {
  const node = workflow.nodes.get(nodeId);
  const value = (node ? str(node.attrs, "on_failure") : undefined) ?? str(workflow.attrs, "on_failure") ?? "route";
  return value === "exit" || value === "succeed" ? value : "route";
}

export function retryTarget(workflow: Workflow, nodeId: string): string | undefined {
  const node = workflow.nodes.get(nodeId);
  const candidates = [
    node ? str(node.attrs, "retry_target") : undefined,
    node ? str(node.attrs, "fallback_retry_target") : undefined,
    str(workflow.attrs, "retry_target"),
    str(workflow.attrs, "fallback_retry_target"),
  ];
  return candidates.find((id) => id !== undefined && workflow.nodes.has(id));
}

export function selectNext(
  workflow: Workflow,
  nodeId: string,
  outcome: StageOutcome,
  context: Record<string, unknown>,
): Selection {
  const node = workflow.nodes.get(nodeId);
  const edges = outgoing(workflow, nodeId);
  const isHuman = node?.type === "human";

  const choose = (status: Outcome, allowFallback: boolean): Selection | undefined => {
    const scope = {
      outcome: status,
      ...(outcome.preferredLabel !== undefined ? { preferred_label: outcome.preferredLabel } : {}),
      context,
    };
    const matching = edges.filter((e) => e.condition && evaluateCondition(e.condition, scope));
    const byCondition = pickBest(matching);
    if (byCondition) return { next: byCondition.to, edge: byCondition, status, reason: `Bedingung ${byCondition.conditionText}` };

    if (outcome.preferredLabel) {
      const byLabel = pickBest(edges.filter((e) => edgeMatchesLabel(e, outcome.preferredLabel!)));
      if (byLabel) return { next: byLabel.to, edge: byLabel, status, reason: `Label "${outcome.preferredLabel}"` };
    }

    for (const id of outcome.suggestedNextIds ?? []) {
      const bySuggestion = pickBest(edges.filter((e) => e.to === id));
      if (bySuggestion) return { next: bySuggestion.to, edge: bySuggestion, status, reason: `Vorschlag ${id}` };
    }

    if (!allowFallback) return undefined;
    const fallback = pickBest(edges.filter((e) => !e.conditionText));
    if (fallback) return { next: fallback.to, edge: fallback, status, reason: "Kante ohne Bedingung" };
    return undefined;
  };

  if (outcome.status !== "failed") {
    return choose(outcome.status, true) ?? { status: outcome.status, reason: "keine passende Kante" };
  }

  const explicit = choose("failed", false);
  if (explicit) return explicit;

  const policy = effectiveOnFailure(workflow, nodeId);
  if (policy === "succeed") {
    return choose("succeeded", true) ?? { status: "succeeded", reason: "keine passende Kante" };
  }
  if (policy === "route" && !isHuman) {
    const fallback = pickBest(edges.filter((e) => !e.conditionText));
    if (fallback) return { next: fallback.to, edge: fallback, status: "failed", reason: "Kante ohne Bedingung" };
  }
  const target = retryTarget(workflow, nodeId);
  if (target) return { next: target, status: "failed", reason: `Retry-Ziel ${target}` };
  return { status: "failed", reason: policy === "exit" ? "on_failure=exit" : "keine Kante für failed" };
}
