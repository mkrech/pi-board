import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, RunManager, escapeGitignore } from "../src/board/manager.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

/** Real shell and git executors without pi */
function createLocalExecutorsForTest(): Omit<Executors, "openSession"> {
  return { runCommand: runShell, checkpoint: commitAll, tag: tagHead, head: headCommit };
}

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-test-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "# app\n");
  mkdirSync(join(repo, ".board"));
  writeFileSync(join(repo, ".board", "check.sh"), "test -f feature.txt\n");
  mkdirSync(join(repo, ".board", "workflows"));
  writeFileSync(
    join(repo, ".board", "workflows", "mini.fabro"),
    `digraph Mini {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Build {{ goal }}"]
      checks [script="sh .board/check.sh"]
      start -> implement -> checks
      checks -> exit [condition="outcome=succeeded"]
      checks -> implement
    }`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Fake pi: writes feature.txt into the worktree on the first call */
function fakeExecutors(_run: RunState): Executors {
  return {
    async openSession(options) {
      return {
        async prompt() {
          writeFileSync(join(options.cwd, "feature.txt"), "new\n");
          options.onLog({ kind: "text", text: "done" });
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    runCommand: runShell,
    checkpoint: commitAll,
  };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("RunManager with git", () => {
  it("creates a worktree, commits checkpoints, merges and cleans up", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const workflows = manager.listWorkflows();
    const mini = workflows.find((w) => w.name === "Mini");
    assert.ok(mini, "workflow from .board/workflows is found");
    assert.deepEqual(mini.inputs, ["task"]);
    assert.ok(workflows.some((w) => w.bundled), "examples are included too");
    assert.ok(workflows.some((w) => w.bundled && w.name === "Quick"), "examples that were not copied stay visible");

    // Copying an example into the repo removes the bundled one with the same name from the list
    writeFileSync(join(repo, ".board", "workflows", "quick.fabro"), readFileSync(join(BUNDLED_WORKFLOWS, "quick.fabro")));
    const after = manager.listWorkflows().filter((w) => w.name === "Quick");
    assert.equal(after.length, 1);
    assert.equal(after[0]?.bundled, false);
    rmSync(join(repo, ".board", "workflows", "quick.fabro"));

    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.branch, `run/${state.id}`);
    assert.equal(state.baseBranch, "main");
    assert.ok(existsSync(state.worktree));

    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await waitFor(() => (state.diff?.files ?? 0) > 0);
    assert.deepEqual(state.diff, { files: 1, added: 1, removed: 0 });

    const log = git(state.worktree, "log", "--format=%s", "main..HEAD");
    assert.match(log, /pi-board\(.+\): implement #1/);

    // State lives under .board/runs and is excluded from git locally
    assert.ok(existsSync(join(repo, ".board", "runs", `${state.id}.json`)));
    assert.equal(git(repo, "status", "--porcelain"), "");

    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
    assert.ok(!existsSync(state.worktree), "worktree is removed");
    assert.equal(git(repo, "branch", "--list", state.branch).trim(), "", "run branch is deleted");
    assert.match(git(repo, "log", "-1", "--format=%s"), /pi-board: Feature X/);
    assert.equal(manager.list().length, 0);
  });

  it("aborts on merge conflicts without touching the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const a = await manager.createRun(mini.path, "A", { task: "A" });
    const b = await manager.createRun(mini.path, "B", { task: "B" });
    await waitFor(() => a.status === "succeeded" && b.status === "succeeded");
    // B changes feature.txt differently from A
    writeFileSync(join(b.worktree, "feature.txt"), "different\n");
    await commitAll(b.worktree, "B different");
    await manager.merge(a.id);
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(b.id), /Merge conflict .* in: feature\.txt\. Nothing changed/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.ok(!existsSync(join(repo, ".git", "MERGE_HEAD")));
    assert.ok(existsSync(b.worktree), "the run's worktree is kept");
    assert.equal(manager.get(b.id)?.state.status, "succeeded");
  });

  it("refuses the merge if the run creates a file that is untracked in the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    // The main checkout has its own uncommitted feature.txt (like an old .board/check.sh)
    writeFileSync(join(repo, "feature.txt"), "local\n");
    // git overwrites ignored files anyway, they do not get in the way
    writeFileSync(join(repo, ".git", "info", "exclude"), "\nnotes.txt\n", { flag: "a" });
    writeFileSync(join(repo, "notes.txt"), "local\n");
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(state.id), /Untracked in the repo, but the run creates them: feature\.txt\. .*nothing was changed/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "local\n", "local file is left untouched");
    assert.ok(existsSync(state.worktree), "the run's worktree is kept");
    assert.equal(manager.get(state.id)?.state.merged, undefined);

    // After moving it away the merge works
    rmSync(join(repo, "feature.txt"));
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("refuses the merge if another branch is checked out in the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Y", { task: "Y" });
    await waitFor(() => state.status === "succeeded");
    git(repo, "checkout", "-q", "-b", "other");
    await assert.rejects(manager.merge(state.id), /not the base branch "main"/);
    git(repo, "checkout", "-q", "main");
    await manager.discard(state.id);
    assert.ok(!existsSync(state.worktree));
  });

  it("marks running runs as interrupted after a restart", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    const saved = { id: "abc", status: "waiting", history: [{ status: "waiting" }], pending: { id: "q" }, stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(repo, ".board", "runs", "abc.json"), JSON.stringify(saved));
    const manager = new RunManager({ repo });
    manager.loadPersisted();
    const run = manager.get("abc")!.state;
    assert.equal(run.status, "interrupted");
    assert.equal(run.pending, undefined);
    assert.equal(run.history[0]?.status, "cancelled");
    assert.ok(run.finishedAt, "end time set, the duration stops counting");
  });

  it("repairs old interrupted state without an end time using the last activity", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    const saved = { id: "old", status: "interrupted", createdAt: 1000, updatedAt: 5000, history: [{ status: "running", startedAt: 2000 }], stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(repo, ".board", "runs", "old.json"), JSON.stringify(saved));
    const manager = new RunManager({ repo });
    manager.loadPersisted();
    const run = manager.get("old")!.state;
    assert.equal(run.finishedAt, 5000);
    assert.equal(run.history[0]?.endedAt, 5000);
    assert.equal(run.history[0]?.status, "cancelled");
  });

  it("sets the running stage to cancelled on quit", async () => {
    const repo = makeRepo();
    const slow: (run: RunState) => Executors = () => ({
      async openSession() {
        let abort: () => void = () => {};
        return {
          prompt: () => new Promise((resolve) => (abort = () => resolve({ text: "", aborted: true }))),
          async steer() {},
          async followUp() {},
          async abort() {
            abort();
          },
          async close() {},
        };
      },
      runCommand: runShell,
    });
    const manager = new RunManager({ repo, executors: slow });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "S", { task: "S" });
    await waitFor(() => state.currentNode === "implement");
    await manager.shutdown();
    const saved = JSON.parse(readFileSync(join(repo, ".board", "runs", `${state.id}.json`), "utf8")) as RunState;
    assert.equal(saved.status, "interrupted");
    assert.equal(saved.history.at(-1)?.status, "cancelled");
  });

  it("resumes an interrupted run in the same worktree after a restart", async () => {
    const repo = makeRepo();
    const hanging: (run: RunState) => Executors = () => ({
      async openSession() {
        let release: () => void = () => {};
        return {
          prompt: () => new Promise((resolve) => (release = () => resolve({ text: "", aborted: true }))),
          async steer() {},
          async followUp() {},
          async abort() {
            release();
          },
          async close() {},
        };
      },
      runCommand: runShell,
    });
    const first = new RunManager({ repo, executors: hanging });
    const mini = first.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await first.createRun(mini.path, "Resume", { task: "Resume" });
    await waitFor(() => state.currentNode === "implement");
    await first.shutdown();

    // "restart": a new manager reads the saved state
    const second = new RunManager({ repo, executors: fakeExecutors });
    second.loadPersisted();
    const saved = second.get(state.id)!.state;
    assert.equal(saved.status, "interrupted");
    assert.deepEqual(second.resumable().map((r) => r.id), [state.id]);
    assert.equal(second.resumeBlocker(state.id), undefined);

    second.resume(state.id);
    await waitFor(() => saved.status === "succeeded" || saved.status === "failed");
    assert.equal(saved.status, "succeeded", saved.error);
    assert.equal(saved.resumes, 1);
    assert.deepEqual(
      saved.history.map((s) => `${s.nodeId}:${s.status}`),
      ["start:succeeded", "implement:cancelled", "implement:succeeded", "checks:succeeded", "exit:succeeded"],
    );
    assert.equal(saved.visits.implement, 1);
    assert.equal(readFileSync(join(saved.worktree, "feature.txt"), "utf8"), "new\n");
    await second.discard(state.id);
  });

  it("refuses to resume without a worktree or with the wrong status", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    assert.match(manager.resumeBlocker(state.id) ?? "", /Only interrupted or cancelled/);
    state.status = "interrupted";
    rmSync(state.worktree, { recursive: true, force: true });
    assert.match(manager.resumeBlocker(state.id) ?? "", /worktree .* no longer exists/);
    assert.throws(() => manager.resume(state.id), /no longer exists/);
  });

  it("versions: tags in real git, merges only the last version, discarding deletes the tags", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".board", "workflows", "ver.fabro"),
      `digraph Ver {
        graph [goal="{{ inputs.task }}", budget="30m"]
        start [shape=Mdiamond] exit [shape=Msquare]
        v1    [prompt="v1"]
        check [script="test -f feature.txt", version=true]
        later [prompt="unpublished"]
        start -> v1 -> check -> later -> exit
      }`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ver");
    const byNode: (run: RunState) => Executors = (run) => ({
      ...createLocalExecutorsForTest(),
      async openSession(options) {
        return {
          async prompt() {
            const file = options.nodeId === "v1" ? "feature.txt" : "later.txt";
            writeFileSync(join(options.cwd, file), `${options.nodeId}\n`);
            return { text: "ok", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
    });
    const manager = new RunManager({ repo, executors: byNode });
    const wf = manager.listWorkflows().find((w) => w.name === "Ver")!;
    const state = await manager.createRun(wf.path, "Versions", { task: "Versions" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(state.versions?.map((v) => v.tag), [`run/${state.id}/v1`]);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`);
    assert.equal(state.budgetMs, 30 * 60_000);
    assert.deepEqual(manager.mergeTarget(state.id), { ref: `run/${state.id}/v1`, label: `v1 (run/${state.id}/v1)` });

    await manager.merge(state.id);
    assert.ok(existsSync(join(repo, "feature.txt")), "v1 is merged");
    assert.ok(!existsSync(join(repo, "later.txt")), "work after the last version stays out");
    assert.match(git(repo, "log", "-1", "--format=%s"), /v1 \(run\/.+\/v1\)/);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`, "tags remain after the merge");

    // the second run is discarded: its tags disappear
    const second = await manager.createRun(wf.path, "Weg", { task: "Weg" });
    await waitFor(() => second.status === "succeeded" || second.status === "failed");
    assert.equal(second.versions?.length, 1);
    await manager.discard(second.id);
    assert.equal(git(repo, "tag", "-l", `run/${second.id}/*`).trim(), "");
  });

  it("blocks the local merge of a run delivered as a pull/merge request", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "PR", { task: "PR" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(manager.mergeBlocker(state.id), undefined);
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.match(manager.mergeBlocker(state.id) ?? "", /delivered as a pull\/merge request \(https:\/\/github\.com\/o\/r\/pull\/7\)/);
    await assert.rejects(manager.merge(state.id), /pull\/merge request/);
    assert.ok(!existsSync(join(repo, "feature.txt")), "nothing merged");
  });

  it("asks only for inputs that sub-workflows do not get mapped, including the child's goal", () => {
    const repo = makeRepo();
    const dir = join(repo, ".board", "workflows");
    writeFileSync(join(dir, "child.dot"), `digraph Child { graph [goal="{{ inputs.plan }} with {{ inputs.extra }}"]
      start [shape=Mdiamond] exit [shape=Msquare] w [prompt="{{ inputs.plan }}"] start -> w -> exit }`);
    writeFileSync(join(dir, "wrap.fabro"), `digraph Wrap { start [shape=Mdiamond] exit [shape=Msquare]
      h [shape=house, stack.child_workflow="child.dot", inputs.plan="{{ inputs.task }}.md"] start -> h -> exit }`);
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const wrap = manager.listWorkflows().find((w) => w.name === "Wrap")!;
    assert.deepEqual(wrap.load.diagnostics, []);
    assert.deepEqual(wrap.inputs.sort(), ["extra", "task"]);
  });

  it("rejects repos without a commit", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-empty-")));
    roots.push(root);
    git(root, "init", "-q");
    const manager = new RunManager({ repo: root, executors: fakeExecutors });
    const quick = manager.listWorkflows().find((w) => w.name === "Quick")!;
    await assert.rejects(manager.createRun(quick.path, "Z", { task: "Z" }), /no commit yet/);
  });
});

describe("RunManager: worktree directory", () => {
  it("puts worktrees into a directory inside the repo and keeps it out of git status", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: ".worktrees" });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(repo, ".worktrees", `app-run-${state.id}`));
    assert.ok(existsSync(state.worktree));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.match(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /^\/\.worktrees\/$/m);
    assert.equal(git(repo, "status", "--porcelain"), "");
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
    assert.ok(!existsSync(state.worktree), "worktree is removed");
  });

  it("accepts an absolute directory outside the repo and creates it", async () => {
    const repo = makeRepo();
    const dir = join(dirname(repo), "elsewhere", "wt");
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: dir });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(dir, `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.doesNotMatch(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /elsewhere/);
  });

  it("defaults to next to the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(dirname(repo), `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
  });
});

describe("RunManager: worktree directory edge cases", () => {
  it("excludes worktrees placed directly in the repo root (--worktrees .)", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: "." });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(repo, `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });
  it("keeps state and worktrees out of git status when the repo is itself a linked worktree", async () => {
    const main = makeRepo();
    const linked = join(dirname(main), "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    const manager = new RunManager({ repo: linked, executors: fakeExecutors, worktreeDir: ".worktrees" });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(linked, ".worktrees", `linked-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(git(linked, "status", "--porcelain"), "");
  });

  it("excludes a worktree directory inside the repo whose name has pattern characters", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "wtX")); // must stay visible: "wt*" or a character class would hide it
    writeFileSync(join(repo, "wtX", "keep.txt"), "x");
    for (const dir of ["wt[1]", "wt*"]) {
      const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: dir });
      const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
    }
    assert.equal(git(repo, "status", "--porcelain"), "?? wtX/\n");
  });

  it("refuses a worktree directory that is a file", async () => {
    const repo = makeRepo();
    const file = join(dirname(repo), "not-a-dir");
    writeFileSync(file, "x");
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: file });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    await assert.rejects(manager.createRun(mini.path, "Feature X", { task: "Feature X" }), /is a file, not a directory/);
  });
});

describe("escapeGitignore", () => {
  it("makes the repo-root pattern match repo names with pattern characters literally", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-ign-")));
    roots.push(root);
    git(root, "init", "-q");
    for (const name of ["app[1]", "a*b", "plain", "q?x"]) {
      writeFileSync(join(root, ".gitignore"), `/${escapeGitignore(name)}-run-*/\n`);
      mkdirSync(join(root, `${name}-run-abc`), { recursive: true });
      writeFileSync(join(root, `${name}-run-abc`, "f"), "x");
      // check-ignore exits 0 when the path is ignored
      assert.match(git(root, "check-ignore", `${name}-run-abc/f`), /-run-abc\/f/, name);
    }
    writeFileSync(join(root, ".gitignore"), `/${escapeGitignore("a*b")}-run-*/\n`);
    mkdirSync(join(root, "aXXb-run-abc"));
    writeFileSync(join(root, "aXXb-run-abc", "f"), "x");
    assert.throws(() => git(root, "check-ignore", "aXXb-run-abc/f")); // "*" is literal, not a wildcard
  });
});
