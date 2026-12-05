// Load a workflow file: parse, resolve @file references, validate.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DotParseError, parseDot } from "../dot/parse.ts";
import { type Workflow, buildWorkflow } from "./model.ts";
import { expandSubflows } from "./subflow.ts";
import { type Diagnostic, hasErrors, validateWorkflow } from "./validate.ts";

export interface LoadResult {
  workflow?: Workflow;
  diagnostics: Diagnostic[];
}

/** Attributes whose value may point with @ to a file relative to the workflow file */
const FILE_REF_ATTRS = ["prompt", "script", "output_schema"];

function resolveRef(ref: string, baseDir: string): string {
  const path = ref.slice(1);
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(baseDir, path);
}

/**
 * Parse, resolve @file references, validate and expand sub-workflows.
 * `chain` holds the workflow files that include this one (sub-workflows).
 */
export function loadWorkflowSource(source: string, sourcePath?: string, chain: string[] = [], baseDirOverride?: string): LoadResult {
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

  const baseDir = baseDirOverride ?? (sourcePath ? dirname(sourcePath) : process.cwd());
  for (const node of workflow.nodes.values()) {
    for (const key of FILE_REF_ATTRS) {
      const value = node.attrs[key];
      if (!value || !value.text.startsWith("@")) continue;
      if (key === "output_schema" && value.text === "routing") continue;
      const file = resolveRef(value.text, baseDir);
      if (!existsSync(file)) {
        diagnostics.push({ level: "error", message: `"${node.id}": file ${value.text} not found`, line: node.line });
        continue;
      }
      node.attrs[key] = { text: readFileSync(file, "utf8"), quoted: true };
    }
  }

  diagnostics.push(...validateWorkflow(workflow));
  if (!hasErrors(diagnostics)) {
    const nextChain = sourcePath ? [...chain, sourcePath] : chain;
    diagnostics.push(
      ...expandSubflows(
        workflow,
        (ref) => (ref.startsWith("~/") ? resolve(homedir(), ref.slice(2)) : resolve(baseDir, ref)),
        nextChain,
        (path, c) => (existsSync(path) && statSync(path).isFile() ? loadWorkflowFile(path, c) : { diagnostics: [] }),
        (src, dir, c) => loadWorkflowSource(src, undefined, c, dir),
        baseDir,
      ),
    );
  }
  return { workflow, diagnostics };
}

export function loadWorkflowFile(path: string, chain: string[] = []): LoadResult {
  const absolute = resolve(path);
  return loadWorkflowSource(readFileSync(absolute, "utf8"), absolute, chain);
}
