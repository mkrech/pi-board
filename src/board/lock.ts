// Lock per repo: only one pi-board instance may manage a repo's .board/runs and worktrees.
// File .board/lock with process ID, host and start time. Multiple runs within one instance are
// not affected.

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export interface LockInfo {
  pid: number;
  host: string;
  startedAt: number;
}

export class LockError extends Error {
  readonly holder: LockInfo;
  constructor(holder: LockInfo, path: string) {
    const since = new Date(holder.startedAt).toLocaleString();
    super(
      `pi-board is already running for this repo (PID ${holder.pid} on ${holder.host}, since ${since}).\n` +
        `Use that instance or quit it. If it crashed, delete ${path}.`,
    );
    this.name = "LockError";
    this.holder = holder;
  }
}

export function lockPath(boardDir: string): string {
  return join(boardDir, "lock");
}

export function readLock(path: string): LockInfo | undefined {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Partial<LockInfo>;
    if (typeof data.pid !== "number" || typeof data.host !== "string") return undefined;
    return { pid: data.pid, host: data.host, startedAt: Number(data.startedAt) || 0 };
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Acquire the lock. An orphaned lock (process on this host has ended) is taken over.
 * If another host holds the lock, its state cannot be checked; it then counts as active.
 * Returns a function to release it.
 */
export function acquireLock(boardDir: string): { release: () => void; tookOver?: LockInfo } {
  const path = lockPath(boardDir);
  mkdirSync(dirname(path), { recursive: true });
  const me: LockInfo = { pid: process.pid, host: hostname(), startedAt: Date.now() };
  let tookOver: LockInfo | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // wx: fails if the file exists (atomic)
      writeFileSync(path, `${JSON.stringify(me)}\n`, { flag: "wx" });
      const release = () => {
        const current = readLock(path);
        if (current && current.pid === me.pid && current.host === me.host) {
          try {
            unlinkSync(path);
          } catch {
            // already gone
          }
        }
      };
      return tookOver ? { release, tookOver } : { release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = readLock(path);
      const stale = !holder || (holder.host === me.host && !processAlive(holder.pid));
      if (!stale) throw new LockError(holder, path);
      if (holder) tookOver = holder;
      try {
        unlinkSync(path);
      } catch {
        // removed concurrently, try again
      }
    }
  }
  const holder = readLock(path);
  if (holder) throw new LockError(holder, path);
  throw new Error(`Could not acquire lock ${path}`);
}
