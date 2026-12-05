// Validierung nach Fabros Regeln plus Grenzen von pi-board v1.

import { type Workflow, SUPPORTED_TYPES, bool, isLlmNode, outgoing, parseDuration, str } from "./model.ts";
import { PHASES } from "../engine/types.ts";
import { PI_RESOURCE_ATTRS } from "./pi-resources.ts";
import { parseStylesheet } from "./stylesheet.ts";

export interface Diagnostic {
  level: "error" | "warning";
  message: string;
  line?: number;
}

const FIDELITIES = new Set(["full", "compact", "truncate", "summary:high", "summary:medium", "summary:low"]);

export function validateWorkflow(workflow: Workflow): Diagnostic[] {
  const out: Diagnostic[] = [];
  const error = (message: string, line?: number) => out.push({ level: "error", message, ...(line ? { line } : {}) });
  const warn = (message: string, line?: number) => out.push({ level: "warning", message, ...(line ? { line } : {}) });

  const nodes = [...workflow.nodes.values()];
  const starts = nodes.filter((n) => n.type === "start");
  const exits = nodes.filter((n) => n.type === "exit");
  if (starts.length !== 1) error(`Genau ein Start-Knoten nötig (shape=Mdiamond), gefunden: ${starts.length}`);
  if (exits.length !== 1) error(`Genau ein Exit-Knoten nötig (shape=Msquare), gefunden: ${exits.length}`);

  for (const [id, line] of workflow.undeclared) {
    error(`Knoten "${id}" wird in einer Kante verwendet, aber nie deklariert`, line);
  }

  for (const edge of workflow.edges) {
    const from = workflow.nodes.get(edge.from);
    const to = workflow.nodes.get(edge.to);
    if (to?.type === "start") error(`Kante ${edge.from} -> ${edge.to}: Start-Knoten darf keine eingehenden Kanten haben`, edge.line);
    if (from?.type === "exit") error(`Kante ${edge.from} -> ${edge.to}: Exit-Knoten darf keine ausgehenden Kanten haben`, edge.line);
    if (edge.conditionError) error(edge.conditionError, edge.line);
    const fidelity = str(edge.attrs, "fidelity");
    if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unbekannte fidelity "${fidelity}"`, edge.line);
    if (bool(edge.attrs, "loop_restart")) warn(`loop_restart wird in v1 ignoriert (${edge.from} -> ${edge.to})`, edge.line);
  }

  // Erreichbarkeit
  const start = starts[0];
  if (start) {
    const seen = new Set<string>([start.id]);
    const queue = [start.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const edge of outgoing(workflow, id)) {
        if (!seen.has(edge.to) && workflow.nodes.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
      // Retry-Ziele zählen als erreichbar
      const node = workflow.nodes.get(id);
      for (const key of ["retry_target", "fallback_retry_target"]) {
        const target = node ? str(node.attrs, key) : undefined;
        if (target && !seen.has(target) && workflow.nodes.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
    for (const node of nodes) {
      if (!seen.has(node.id)) error(`Knoten "${node.id}" ist vom Start aus nicht erreichbar`, node.line);
    }
  }

  for (const node of nodes) {
    if (node.unknownType !== undefined) {
      error(`Unbekannter Knotentyp "${node.unknownType}" bei "${node.id}"`, node.line);
      continue;
    }
    if (!SUPPORTED_TYPES.has(node.type)) {
      error(`Knotentyp "${node.type}" (${node.id}) wird in pi-board v1 nicht unterstützt`, node.line);
    }
    const hasPrompt = node.attrs.prompt !== undefined;
    const hasScript = node.attrs.script !== undefined;
    if (hasPrompt && hasScript) error(`"${node.id}" hat prompt und script; nur eins von beiden ist erlaubt`, node.line);
    if (isLlmNode(node) && !hasPrompt) error(`LLM-Knoten "${node.id}" braucht ein prompt-Attribut`, node.line);
    if (node.type === "command" && !hasScript) error(`Command-Knoten "${node.id}" braucht ein script-Attribut`, node.line);

    const out = outgoing(workflow, node.id);
    if (node.type !== "exit" && out.length === 0) error(`Knoten "${node.id}" hat keine ausgehende Kante`, node.line);
    if (node.type === "conditional") {
      if (out.length < 2 || !out.some((e) => e.conditionText)) {
        error(`Conditional-Knoten "${node.id}" braucht mehrere ausgehende Kanten mit Bedingungen`, node.line);
      }
    }
    if (node.type === "human") {
      const choices = out.filter((e) => !e.freeform && !e.conditionText);
      if (choices.length === 0 && !out.some((e) => e.freeform)) {
        error(`Human-Gate "${node.id}" braucht mindestens eine Option (Kanten-Label) oder eine freeform-Kante`, node.line);
      }
      for (const edge of choices) {
        if (!edge.label) warn(`Kante ${edge.from} -> ${edge.to} am Human-Gate hat kein Label`, edge.line);
      }
    }

    const fidelity = str(node.attrs, "fidelity");
    if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unbekannte fidelity "${fidelity}" bei "${node.id}"`, node.line);
    if (str(node.attrs, "thread_id") !== undefined && (fidelity ?? str(workflow.attrs, "default_fidelity")) !== "full") {
      error(`"${node.id}": thread_id setzt fidelity="full" voraus`, node.line);
    }
    for (const key of ["retry_target", "fallback_retry_target"]) {
      const target = str(node.attrs, key);
      if (target !== undefined && !workflow.nodes.has(target)) error(`${key} "${target}" bei "${node.id}" existiert nicht`, node.line);
    }
    const phase = str(node.attrs, "phase");
    if (phase !== undefined && !PHASES.has(phase)) error(`Unbekannte phase "${phase}" bei "${node.id}" (erlaubt: plan, work, verify)`, node.line);
    const schema = str(node.attrs, "output_schema");
    if (schema !== undefined && schema !== "routing") {
      error(`"${node.id}": output_schema="${schema}" wird in v1 nicht unterstützt, nur "routing"`, node.line);
    }
    if (str(node.attrs, "backend") === "acp") error(`"${node.id}": backend="acp" wird nicht unterstützt (pi ist das Backend)`, node.line);
    if (str(node.attrs, "selection") === "random") warn(`"${node.id}": selection="random" wird in v1 deterministisch behandelt`, node.line);
    if (str(node.attrs, "version") !== undefined && bool(node.attrs, "version") === undefined) {
      error(`"${node.id}": version muss true oder false sein`, node.line);
    }
    if (bool(node.attrs, "version") && (node.type === "human" || node.type === "conditional" || node.type === "start" || node.type === "exit")) {
      warn(`"${node.id}": version=true wirkt nur an Agent-, Prompt- und Command-Knoten`, node.line);
    }
    const mcp = str(node.attrs, "pi.mcp");
    if (mcp !== undefined && bool(node.attrs, "pi.mcp") === undefined) error(`"${node.id}": pi.mcp muss true oder false sein`, node.line);
    if (!isLlmNode(node) && PI_RESOURCE_ATTRS.some((k) => node.attrs[k] !== undefined)) {
      warn(`"${node.id}": pi.extensions/pi.skills/pi.mcp wirken nur auf Agent- und Prompt-Knoten`, node.line);
    }
    if (bool(node.attrs, "goal_gate") && !str(node.attrs, "retry_target") && !str(workflow.attrs, "retry_target")) {
      error(`Goal-Gate "${node.id}" braucht ein retry_target (am Knoten oder am Graph)`, node.line);
    }
  }

  for (const key of ["retry_target", "fallback_retry_target"]) {
    const target = str(workflow.attrs, key);
    if (target !== undefined && !workflow.nodes.has(target)) error(`Graph-${key} "${target}" existiert nicht`);
  }
  const fidelity = str(workflow.attrs, "default_fidelity");
  if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unbekannte default_fidelity "${fidelity}"`);
  if (str(workflow.attrs, "pi.mcp") !== undefined && bool(workflow.attrs, "pi.mcp") === undefined) {
    error("Graph-Attribut pi.mcp muss true oder false sein");
  }
  const budget = str(workflow.attrs, "budget");
  if (budget !== undefined && !parseDuration(budget)) error(`budget "${budget}" ist keine Dauer (z. B. 20m, 1h)`);
  if (str(workflow.attrs, "budget_steer") !== undefined && bool(workflow.attrs, "budget_steer") === undefined) {
    error("Graph-Attribut budget_steer muss true oder false sein");
  }
  if (budget === undefined && workflowUsesBudgetKeys(workflow)) {
    warn("Bedingungen nutzen internal.remaining_min/budget_exhausted, aber der Graph hat kein budget");
  }

  // Knoten eines Threads teilen eine pi-Session; nur die Ressourcen des ersten Knotens wirken
  const threads = new Map<string, string[]>();
  for (const node of nodes) {
    const t = node.type === "agent" && str(node.attrs, "fidelity") === "full" ? str(node.attrs, "thread_id") : undefined;
    if (!t) continue;
    const key = PI_RESOURCE_ATTRS.map((k) => str(node.attrs, k) ?? "").join("|");
    threads.set(t, [...(threads.get(t) ?? []), key]);
  }
  for (const [t, keys] of threads) {
    if (new Set(keys).size > 1) {
      warn(`Thread "${t}": Knoten haben unterschiedliche pi.extensions/pi.skills/pi.mcp; es gilt die Einstellung des ersten ausgeführten Knotens`);
    }
  }

  const stylesheet = str(workflow.attrs, "model_stylesheet");
  if (stylesheet !== undefined && !stylesheet.includes("{{")) {
    try {
      parseStylesheet(stylesheet);
    } catch (err) {
      error((err as Error).message);
    }
  }

  return out;
}

function workflowUsesBudgetKeys(workflow: Workflow): boolean {
  return workflow.edges.some((e) => /internal\.(remaining_min|budget_exhausted)/.test(e.conditionText ?? ""));
}

export function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((d) => d.level === "error");
}
