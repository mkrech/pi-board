// git-Hilfen: Worktrees pro Run, Checkpoints, Diffstat, Merge. Alle Aufrufe ohne Shell (execFile).

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DiffStat } from "../engine/types.ts";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(" ")}: ${(e.stderr || e.message).trim()}`);
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
}

export async function currentBranch(repo: string): Promise<string> {
  const name = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (name === "HEAD") throw new GitError("Das Repo ist im Zustand detached HEAD; bitte einen Branch auschecken");
  return name;
}

export async function hasCommits(repo: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** Keine Änderungen an versionierten Dateien; unversionierte Dateien (z. B. .board/) stören einen Merge nicht */
export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])).trim() === "";
}

export function worktreePathFor(repo: string, runId: string): string {
  return join(dirname(repo), `${basename(repo)}-run-${runId}`);
}

export async function createWorktree(repo: string, path: string, branch: string, base: string): Promise<void> {
  if (existsSync(path)) throw new GitError(`Pfad existiert schon: ${path}`);
  await git(repo, ["worktree", "add", "-b", branch, path, base]);
}

/** Alle Änderungen committen; false, wenn es nichts zu committen gab */
export async function commitAll(cwd: string, message: string): Promise<boolean> {
  await git(cwd, ["add", "-A"]);
  if ((await git(cwd, ["diff", "--cached", "--name-only"])).trim() === "") return false;
  await git(cwd, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "commit", "-q", "--no-verify", "-m", message]);
  return true;
}

export function parseShortstat(text: string): DiffStat {
  const num = (re: RegExp) => Number(re.exec(text)?.[1] ?? 0);
  return {
    files: num(/(\d+) files? changed/),
    added: num(/(\d+) insertions?\(\+\)/),
    removed: num(/(\d+) deletions?\(-\)/),
  };
}

/** Diff des Worktrees (inkl. nicht committeter Änderungen) gegen den Basis-Branch */
export async function diffStat(worktree: string, base: string): Promise<DiffStat> {
  const mergeBase = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  // Unversionierte Dateien zählen mit: intent-to-add wäre invasiv, daher nur bekannte Dateien
  return parseShortstat(await git(worktree, ["diff", "--shortstat", mergeBase]));
}

export async function diffText(worktree: string, base: string): Promise<string> {
  const mergeBase = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  return git(worktree, ["diff", "--stat", "--patch", "--no-color", mergeBase]);
}

/**
 * Run-Branch in den Basis-Branch mergen. Voraussetzung: im Haupt-Checkout ist der Basis-Branch
 * ausgecheckt und es gibt keine offenen Änderungen.
 */
/** Dateien, die beim Mergen von branch in base kollidieren würden (ohne Arbeitsverzeichnis anzufassen) */
export async function mergeConflicts(repo: string, base: string, branch: string): Promise<string[]> {
  try {
    await execFileAsync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, branch], { cwd: repo });
    return [];
  } catch (err) {
    // Exit-Code 1 = Konflikte; stdout: Tree-OID, dann die Dateien mit Konflikt
    const e = err as { code?: number; stdout?: string; stderr?: string; message: string };
    if (e.code === 1 && typeof e.stdout === "string" && e.stdout.trim()) {
      return e.stdout.trim().split("\n").slice(1).filter(Boolean);
    }
    throw new GitError(`git merge-tree: ${(e.stderr || e.message).trim()}`);
  }
}

export class MergeConflictError extends GitError {
  readonly files: string[];
  constructor(branch: string, base: string, files: string[]) {
    super(`Merge-Konflikt zwischen ${branch} und ${base} in: ${files.join(", ")}. Nichts geändert.`);
    this.name = "MergeConflictError";
    this.files = files;
  }
}

/**
 * Unversionierte Dateien im Haupt-Checkout, die der Branch gegenüber base neu anlegt. git merge würde
 * sie nicht überschreiben und abbrechen; merge-tree sieht das Arbeitsverzeichnis nicht.
 * Ignorierte Dateien (.gitignore, .git/info/exclude) überschreibt git ohne Rückfrage, sie zählen nicht.
 */
export async function untrackedCollisions(repo: string, base: string, branch: string): Promise<string[]> {
  const untracked = new Set(lines(await git(repo, ["ls-files", "--others", "--exclude-standard"])));
  if (untracked.size === 0) return [];
  const added = lines(await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=A", base, branch]));
  return added.filter((f) => untracked.has(f));
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

export class UntrackedCollisionError extends GitError {
  readonly files: string[];
  constructor(files: string[]) {
    super(
      `Unversioniert im Repo, der Run legt sie aber an: ${files.join(", ")}. ` +
        "git würde sie überschreiben, deshalb nichts geändert. Bitte verschieben oder löschen und erneut mergen.",
    );
    this.name = "UntrackedCollisionError";
    this.files = files;
  }
}

export async function mergeRun(repo: string, branch: string, base: string, message: string): Promise<void> {
  const head = await currentBranch(repo);
  if (head !== base) throw new GitError(`Im Repo ist "${head}" ausgecheckt, nicht der Basis-Branch "${base}"`);
  if (!(await isClean(repo))) throw new GitError("Das Repo hat nicht committete Änderungen an versionierten Dateien; bitte erst committen oder stashen");
  const collisions = await untrackedCollisions(repo, base, branch);
  if (collisions.length > 0) throw new UntrackedCollisionError(collisions);
  const conflicts = await mergeConflicts(repo, base, branch);
  if (conflicts.length > 0) throw new MergeConflictError(branch, base, conflicts);
  try {
    await git(repo, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "merge", "--no-ff", "--no-edit", "-m", message, branch]);
  } catch (err) {
    await git(repo, ["merge", "--abort"]).catch(() => {});
    throw new GitError(`Merge fehlgeschlagen und abgebrochen: ${(err as Error).message}`);
  }
}

export async function headCommit(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

/** Annotierten Tag auf HEAD setzen (überschreibt nicht); liefert den Commit */
export async function tagHead(cwd: string, name: string, message: string): Promise<string> {
  await git(cwd, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "tag", "-a", name, "-m", message]);
  return headCommit(cwd);
}

/** Alle Tags mit diesem Präfix löschen (z. B. run/<id>/) */
export async function deleteTags(repo: string, prefix: string): Promise<string[]> {
  const tags = (await git(repo, ["tag", "-l", `${prefix}*`])).split("\n").map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0) await git(repo, ["tag", "-d", ...tags]);
  return tags;
}

export async function removeWorktree(repo: string, path: string, branch: string, deleteBranch: boolean): Promise<void> {
  if (existsSync(path)) await git(repo, ["worktree", "remove", "--force", path]);
  else await git(repo, ["worktree", "prune"]).catch(() => {});
  if (deleteBranch) await git(repo, ["branch", "-D", branch]).catch(() => {});
}
