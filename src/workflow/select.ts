// Edge selection after a node finishes, in the same order as Fabro:
// 1. Conditions that match (highest weight, then smallest target ID)
// 2. preferred_label (label comparison without the shortcut)
// 3. suggested_next_ids (first ID with a matching edge)
// 4. Failure policy on failed: route -> continue, exit -> end, succeed -> choose again as succeeded
// 5. Edges without a condition (highest weight, then smallest target ID); not for failed human gates
// 6. Retry target on failed: node retry_target, fallback_retry_target, then graph values

import { evaluateCondition } from "./condition.ts";
import { edgeMatchesLabel } from "./human.ts";
import { type OnFailure, type Workflow, type WorkflowEdge, graphAttrs, outgoing, str } from "./model.ts";
import type { Outcome } from "./routing.ts";

export interface StageOutcome {
  status: Outcome;
  preferredLabel?: string;
  suggestedNextIds?: string[];
  failureReason?: string;
}

export interface Selection {
  /** Next node; missing if the run ends here */
  next?: string;
  edge?: WorkflowEdge;
  /** Final status (upgraded with on_failure=succeed) */
  status: Outcome;
  reason: string;
}

function pickBest(edges: WorkflowEdge[]): WorkflowEdge | undefined {
  return [...edges].sort((a, b) => b.weight - a.weight || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0))[0];
}

export function effectiveOnFailure(workflow: Workflow, nodeId: string): OnFailure {
  const node = workflow.nodes.get(nodeId);
  const value = (node ? str(node.attrs, "on_failure") : undefined) ?? str(graphAttrs(workflow, node), "on_failure") ?? "route";
  return value === "exit" || value === "succeed" ? value : "route";
}

export function retryTarget(workflow: Workflow, nodeId: string): string | undefined {
  const node = workflow.nodes.get(nodeId);
  const candidates = [
    node ? str(node.attrs, "retry_target") : undefined,
    node ? str(node.attrs, "fallback_retry_target") : undefined,
    str(graphAttrs(workflow, node), "retry_target"),
    str(graphAttrs(workflow, node), "fallback_retry_target"),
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
    if (byCondition) return { next: byCondition.to, edge: byCondition, status, reason: `condition ${byCondition.conditionText}` };

    if (outcome.preferredLabel) {
      const byLabel = pickBest(edges.filter((e) => edgeMatchesLabel(e, outcome.preferredLabel!)));
      if (byLabel) return { next: byLabel.to, edge: byLabel, status, reason: `label "${outcome.preferredLabel}"` };
    }

    for (const id of outcome.suggestedNextIds ?? []) {
      const bySuggestion = pickBest(edges.filter((e) => e.to === id));
      if (bySuggestion) return { next: bySuggestion.to, edge: bySuggestion, status, reason: `suggestion ${id}` };
    }

    if (!allowFallback) return undefined;
    const fallback = pickBest(edges.filter((e) => !e.conditionText));
    if (fallback) return { next: fallback.to, edge: fallback, status, reason: "edge without condition" };
    return undefined;
  };

  if (outcome.status !== "failed") {
    return choose(outcome.status, true) ?? { status: outcome.status, reason: "no matching edge" };
  }

  const explicit = choose("failed", false);
  if (explicit) return explicit;

  const policy = effectiveOnFailure(workflow, nodeId);
  if (policy === "succeed") {
    return choose("succeeded", true) ?? { status: "succeeded", reason: "no matching edge" };
  }
  if (policy === "route" && !isHuman) {
    const fallback = pickBest(edges.filter((e) => !e.conditionText));
    if (fallback) return { next: fallback.to, edge: fallback, status: "failed", reason: "edge without condition" };
  }
  const target = retryTarget(workflow, nodeId);
  if (target) return { next: target, status: "failed", reason: `retry target ${target}` };
  return { status: "failed", reason: policy === "exit" ? "on_failure=exit" : "no edge for failed" };
}
