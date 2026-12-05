# Decisions and deviations from Fabro

pi-board runs a subset of the [Fabro workflow language](https://docs.fabro.sh/reference/dot-language). This page lists what was decided and where pi-board deliberately differs. Status: stage 1 (v0.1).

## Settled

| Topic | Decision |
|---|---|
| Language, UI | TypeScript (Node ≥ 22.18, type stripping), `@earendil-works/pi-tui` on the alternate screen |
| Agent | pi via `pi --mode rpc`, a small client of its own (`src/exec/pi-rpc.ts`) instead of `RpcClient`, because the latter starts `node dist/cli.js` and does not forward extension dialogs |
| Isolation | one git worktree per run: `../<repo>-run-<id>`, branch `run/<id>`, base = branch checked out at start |
| Checkpoints | commit after every agent and command stage if something changed (`pi-board(<id>): <node> #<visit>`) |
| Merge | local `git merge --no-ff` into the base branch; prerequisite: the base is checked out and clean in the main checkout. Afterwards remove worktree and branch |
| Workflows | `.board/workflows/*.fabro` in the repo, plus the examples from `examples/workflows` |
| State | `.board/runs/<id>.json`, pi sessions under `.board/sessions/`; both excluded via `.git/info/exclude` (the repo's `.gitignore` stays unchanged) |
| Lock | `.board/lock` (PID, machine, start time): only one pi-board instance per repo. An orphaned lock of the same machine is taken over; the lock of another machine always counts as active. Multiple runs per instance are unaffected |
| Merge | checks in advance with `git merge-tree` for conflicts and changes nothing on conflict |
| Versions and budget | custom attributes `budget`, `budget_steer` (graph) and `version` (node), not a Fabro standard. Tags `run/<id>/v<n>`, deleted on discard, kept on merge. For runs with versions, the merge takes the last version tag instead of the branch end. The budget expires softly (edges check `internal.budget_exhausted`), optionally with a one-time steer hint |
| pi resources | custom attributes `pi.extensions`, `pi.skills`, `pi.mcp` (not a Fabro standard), node before graph, default like pi itself (load everything). Take effect when a pi session is opened, so in threads only via the first node |
| Columns | from the run state, not from the graph: human gate/pi dialog → Pending; command/conditional or agent after the first command → Verify; agent/prompt before that → Working; finished → Merge |
| Not supported | workflows with `parallel`, `parallel.fan_in`, `wait`, `stack.manager_loop`, `backend="acp"` or their own `output_schema` are rejected with a clear message |

## Readings where Fabro's docs are open

- **Conditional nodes** (`diamond`): conditions see the `outcome` and `preferred_label` of the previous stage. The diamond itself does not overwrite them.
- **Visit limit:** `max_visits=N` allows N executions; attempt N+1 makes the run fail.
- **Retries:** `max_retries=N` means N+1 attempts, only on execution errors (pi crashed, cannot start). An agent's `outcome: failed` is not retried. `default_max_retries` is 0.
- **Labels** are compared without the shorthand, trimmed and case-insensitively.
- **No matching edge** after a successful node: the run fails with a reference to the node.
- **Stylesheet:** per property the highest specificity wins (`*` < shape < `.class` < `#id`); the shape selector also matches the implicit shape (agent = `box`).

## Deliberately different from Fabro

- **Templates:** only `{{ goal }}`, `{{ inputs.X }}`, `{{ vars.X }}`, no full MiniJinja. `goal` without a graph attribute is the task from the dialog; the task is also available as `inputs.task`.
- **Fidelity:** `full` continues the pi session (thread = `thread_id`, without `thread_id` a shared run thread). All other levels start a new session with the same compact preamble (goal, stages, context, last response, last command output); `truncate` contains only goal and run ID.
- **Delta in the thread:** when a thread session is continued, it gets a block "New since your last stage" with the stages in between and the last command output. Otherwise a fix node in the thread would know nothing about failed checks.
- **Prompt nodes** (`tab`) always run in their own pi session with `--no-tools`, even with `thread_id`.
- **Model switch in the thread:** the session keeps the model of the first node in the thread. A node with its own model therefore needs its own session (no `thread_id`).
- **Goal workflow:** unlike Fabro, the completion audit does not run in the `work` thread but in its own session. It thus checks independently of the history and can use a different model; its result reaches `work` via the delta block.
- **Routing JSON:** only from the response text (no `status.json` fallback). With `output_schema="routing"` there are up to `output_retries` (default 2) correction rounds in the same session.
- **Extension dialogs:** `select`, `confirm`, `input` and `editor` from pi extensions appear as a question in the Pending column.
- **Ignored with a warning:** `loop_restart`, `selection="random"` (deterministic).
- **Board phase (`phase`, own extension):** Fabro has no board columns. pi-board derives them from the node: command nodes start the Verify phase, afterwards the card stays in Verify. This does not fit checks *before* implementation (preflight checks in `implement-plan`), so `phase="plan" | "work" | "verify"` sets the phase on the node. There is deliberately no separate "Plan" column: planning and implementation demand nothing from the user; the columns show where the user is needed (Pending, Merge). The card shows the running node anyway.
- **Resuming after a restart:** at the interrupted node, the visit does not count twice. Thread sessions are reopened via `pi --session` (the session file is in `threads` of the run state); a thread whose last stage was the cancelled one gets the delta since the stage before it on resume. If the session is missing, `summary:high` applies as in Fabro (the same compact preamble in pi-board). The workflow is reloaded.
