import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

/** Echte Shell- und git-Ausführer ohne pi */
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
      implement [prompt="Baue {{ goal }}"]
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

/** Fake-pi: schreibt beim ersten Aufruf feature.txt in den Worktree */
function fakeExecutors(_run: RunState): Executors {
  return {
    async openSession(options) {
      return {
        async prompt() {
          writeFileSync(join(options.cwd, "feature.txt"), "neu\n");
          options.onLog({ kind: "text", text: "fertig" });
          return { text: "fertig", aborted: false };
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

describe("RunManager mit git", () => {
  it("legt Worktree an, committet Checkpoints, merged und räumt auf", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const workflows = manager.listWorkflows();
    const mini = workflows.find((w) => w.name === "Mini");
    assert.ok(mini, "Workflow aus .board/workflows wird gefunden");
    assert.deepEqual(mini.inputs, ["task"]);
    assert.ok(workflows.some((w) => w.bundled), "Beispiele sind auch dabei");
    assert.ok(workflows.some((w) => w.bundled && w.name === "Quick"), "nicht kopierte Beispiele bleiben sichtbar");

    // Kopiert man ein Beispiel ins Repo, verschwindet die gleichnamige Vorlage aus der Liste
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

    // Zustand liegt unter .board/runs und ist lokal von git ausgeschlossen
    assert.ok(existsSync(join(repo, ".board", "runs", `${state.id}.json`)));
    assert.equal(git(repo, "status", "--porcelain"), "");

    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "neu\n");
    assert.ok(!existsSync(state.worktree), "Worktree ist entfernt");
    assert.equal(git(repo, "branch", "--list", state.branch).trim(), "", "Run-Branch ist gelöscht");
    assert.match(git(repo, "log", "-1", "--format=%s"), /pi-board: Feature X/);
    assert.equal(manager.list().length, 0);
  });

  it("bricht bei Merge-Konflikten ab, ohne das Repo anzufassen", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const a = await manager.createRun(mini.path, "A", { task: "A" });
    const b = await manager.createRun(mini.path, "B", { task: "B" });
    await waitFor(() => a.status === "succeeded" && b.status === "succeeded");
    // B ändert feature.txt anders als A
    writeFileSync(join(b.worktree, "feature.txt"), "anders\n");
    await commitAll(b.worktree, "B anders");
    await manager.merge(a.id);
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(b.id), /Merge-Konflikt .* in: feature\.txt\. Nichts geändert/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.ok(!existsSync(join(repo, ".git", "MERGE_HEAD")));
    assert.ok(existsSync(b.worktree), "Worktree des Runs bleibt erhalten");
    assert.equal(manager.get(b.id)?.state.status, "succeeded");
  });

  it("verweigert den Merge, wenn der Run eine Datei anlegt, die im Repo unversioniert liegt", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    // Im Haupt-Checkout liegt eine eigene, nicht committete feature.txt (wie eine alte .board/check.sh)
    writeFileSync(join(repo, "feature.txt"), "lokal\n");
    // ignorierte Dateien überschreibt git ohnehin, sie stören nicht
    writeFileSync(join(repo, ".git", "info", "exclude"), "\nnotes.txt\n", { flag: "a" });
    writeFileSync(join(repo, "notes.txt"), "lokal\n");
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(state.id), /Unversioniert im Repo, der Run legt sie aber an: feature\.txt\. .*nichts geändert/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "lokal\n", "lokale Datei bleibt unangetastet");
    assert.ok(existsSync(state.worktree), "Worktree des Runs bleibt erhalten");
    assert.equal(manager.get(state.id)?.state.merged, undefined);

    // Nach dem Wegräumen klappt der Merge
    rmSync(join(repo, "feature.txt"));
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "neu\n");
  });

  it("verweigert den Merge, wenn im Repo ein anderer Branch ausgecheckt ist", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Y", { task: "Y" });
    await waitFor(() => state.status === "succeeded");
    git(repo, "checkout", "-q", "-b", "other");
    await assert.rejects(manager.merge(state.id), /nicht der Basis-Branch "main"/);
    git(repo, "checkout", "-q", "main");
    await manager.discard(state.id);
    assert.ok(!existsSync(state.worktree));
  });

  it("markiert laufende Runs nach einem Neustart als unterbrochen", async () => {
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
    assert.ok(run.finishedAt, "Endzeit gesetzt, die Dauer zählt nicht weiter");
  });

  it("repariert alte unterbrochene Stände ohne Endzeit mit der letzten Aktivität", () => {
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

  it("setzt beim Beenden die laufende Stage auf cancelled", async () => {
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

  it("setzt einen unterbrochenen Run nach einem Neustart im selben Worktree fort", async () => {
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
    const state = await first.createRun(mini.path, "Fortsetzen", { task: "Fortsetzen" });
    await waitFor(() => state.currentNode === "implement");
    await first.shutdown();

    // "Neustart": neuer Manager liest den gespeicherten Zustand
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
    assert.equal(readFileSync(join(saved.worktree, "feature.txt"), "utf8"), "neu\n");
    await second.discard(state.id);
  });

  it("verweigert das Fortsetzen ohne Worktree oder bei falschem Status", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    assert.match(manager.resumeBlocker(state.id) ?? "", /Nur unterbrochene oder abgebrochene/);
    state.status = "interrupted";
    rmSync(state.worktree, { recursive: true, force: true });
    assert.match(manager.resumeBlocker(state.id) ?? "", /Worktree .* existiert nicht mehr/);
    assert.throws(() => manager.resume(state.id), /existiert nicht mehr/);
  });

  it("Versionen: taggt im echten git, merged nur die letzte Version, Verwerfen löscht die Tags", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".board", "workflows", "ver.fabro"),
      `digraph Ver {
        graph [goal="{{ inputs.task }}", budget="30m"]
        start [shape=Mdiamond] exit [shape=Msquare]
        v1    [prompt="v1"]
        check [script="test -f feature.txt", version=true]
        later [prompt="unveröffentlicht"]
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
            const file = options.nodeId === "v1" ? "feature.txt" : "spaeter.txt";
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
    const state = await manager.createRun(wf.path, "Versionen", { task: "Versionen" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(state.versions?.map((v) => v.tag), [`run/${state.id}/v1`]);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`);
    assert.equal(state.budgetMs, 30 * 60_000);
    assert.deepEqual(manager.mergeTarget(state.id), { ref: `run/${state.id}/v1`, label: `v1 (run/${state.id}/v1)` });

    await manager.merge(state.id);
    assert.ok(existsSync(join(repo, "feature.txt")), "v1 ist gemergt");
    assert.ok(!existsSync(join(repo, "spaeter.txt")), "Arbeit nach der letzten Version bleibt draußen");
    assert.match(git(repo, "log", "-1", "--format=%s"), /v1 \(run\/.+\/v1\)/);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`, "Tags bleiben nach dem Merge");

    // zweiter Run wird verworfen: seine Tags verschwinden
    const second = await manager.createRun(wf.path, "Weg", { task: "Weg" });
    await waitFor(() => second.status === "succeeded" || second.status === "failed");
    assert.equal(second.versions?.length, 1);
    await manager.discard(second.id);
    assert.equal(git(repo, "tag", "-l", `run/${second.id}/*`).trim(), "");
  });

  it("lehnt Repos ohne Commit ab", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-empty-")));
    roots.push(root);
    git(root, "init", "-q");
    const manager = new RunManager({ repo: root, executors: fakeExecutors });
    const quick = manager.listWorkflows().find((w) => w.name === "Quick")!;
    await assert.rejects(manager.createRun(quick.path, "Z", { task: "Z" }), /noch keinen Commit/);
  });
});
