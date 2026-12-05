import type { Workflow } from "../workflow/model.ts";
import { str } from "../workflow/model.ts";
import { render } from "../workflow/template.ts";
import type { RunState } from "./types.ts";

export interface NewRunOptions {
  id: string;
  title: string;
  workflow: Workflow;
  workflowPath: string;
  repo: string;
  repoName: string;
  worktree: string;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  vars?: Record<string, string>;
}

/** Render the graph's goal; without a goal attribute the title (the task) is the goal */
export function resolveGoal(workflow: Workflow, title: string, inputs: Record<string, string>, vars: Record<string, string> = {}): string {
  const raw = str(workflow.attrs, "goal");
  if (!raw) return title;
  return render(raw, { inputs, vars });
}

export function createRunState(options: NewRunOptions): RunState {
  const now = Date.now();
  return {
    id: options.id,
    title: options.title,
    workflowPath: options.workflowPath,
    workflowName: options.workflow.name,
    repo: options.repo,
    repoName: options.repoName,
    worktree: options.worktree,
    branch: options.branch,
    baseBranch: options.baseBranch,
    inputs: options.inputs,
    goal: resolveGoal(options.workflow, options.title, options.inputs, options.vars),
    status: "running",
    verifyStarted: false,
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

/** URL of the pull/merge request a run opened (context key pr_url, set by scripts/forge/pr-create.sh) */
export function prUrlOf(state: RunState): string | undefined {
  const url = state.context.pr_url;
  return typeof url === "string" && url.trim() !== "" ? url.trim() : undefined;
}
