// Workflow-Datei laden: parsen, @datei-Verweise auflösen, validieren.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DotParseError, parseDot } from "../dot/parse.ts";
import { type Workflow, buildWorkflow } from "./model.ts";
import { type Diagnostic, validateWorkflow } from "./validate.ts";

export interface LoadResult {
  workflow?: Workflow;
  diagnostics: Diagnostic[];
}

/** Attribute, deren Wert mit @ auf eine Datei relativ zur Workflow-Datei zeigen darf */
const FILE_REF_ATTRS = ["prompt", "script", "output_schema"];

function resolveRef(ref: string, baseDir: string): string {
  const path = ref.slice(1);
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(baseDir, path);
}

export function loadWorkflowSource(source: string, sourcePath?: string): LoadResult {
  let graph;
  try {
    graph = parseDot(source);
  } catch (err) {
    if (err instanceof DotParseError) {
      return { diagnostics: [{ level: "error", message: err.message, line: err.line }] };
    }
    throw err;
  }
  const workflow = buildWorkflow(graph);
  if (sourcePath) workflow.sourcePath = sourcePath;
  const diagnostics: Diagnostic[] = [];

  const baseDir = sourcePath ? dirname(sourcePath) : process.cwd();
  for (const node of workflow.nodes.values()) {
    for (const key of FILE_REF_ATTRS) {
      const value = node.attrs[key];
      if (!value || !value.text.startsWith("@")) continue;
      if (key === "output_schema" && value.text === "routing") continue;
      const file = resolveRef(value.text, baseDir);
      if (!existsSync(file)) {
        diagnostics.push({ level: "error", message: `"${node.id}": Datei ${value.text} nicht gefunden`, line: node.line });
        continue;
      }
      node.attrs[key] = { text: readFileSync(file, "utf8"), quoted: true };
    }
  }

  diagnostics.push(...validateWorkflow(workflow));
  return { workflow, diagnostics };
}

export function loadWorkflowFile(path: string): LoadResult {
  const absolute = resolve(path);
  return loadWorkflowSource(readFileSync(absolute, "utf8"), absolute);
}
