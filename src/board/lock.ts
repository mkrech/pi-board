// Sperre pro Repo: nur eine pi-board-Instanz darf .board/runs und die Worktrees eines Repos verwalten.
// Datei .board/lock mit Prozess-ID, Rechner und Startzeit. Mehrere Runs in einer Instanz sind davon
// nicht betroffen.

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
      `Für dieses Repo läuft schon pi-board (PID ${holder.pid} auf ${holder.host}, seit ${since}).\n` +
        `Nutze diese Instanz, oder beende sie. Ist sie abgestürzt, lösche ${path}.`,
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
    // EPERM: Prozess existiert, gehört aber einem anderen Benutzer
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Sperre setzen. Eine verwaiste Sperre (Prozess auf diesem Rechner beendet) wird übernommen.
 * Hält ein anderer Rechner die Sperre, kann ihr Zustand nicht geprüft werden; sie gilt dann als aktiv.
 * Gibt eine Funktion zum Freigeben zurück.
 */
export function acquireLock(boardDir: string): { release: () => void; tookOver?: LockInfo } {
  const path = lockPath(boardDir);
  mkdirSync(dirname(path), { recursive: true });
  const me: LockInfo = { pid: process.pid, host: hostname(), startedAt: Date.now() };
  let tookOver: LockInfo | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // wx: schlägt fehl, wenn die Datei existiert (atomar)
      writeFileSync(path, `${JSON.stringify(me)}\n`, { flag: "wx" });
      const release = () => {
        const current = readLock(path);
        if (current && current.pid === me.pid && current.host === me.host) {
          try {
            unlinkSync(path);
          } catch {
            // schon weg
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
        // parallel entfernt, neuer Versuch
      }
    }
  }
  const holder = readLock(path);
  if (holder) throw new LockError(holder, path);
  throw new Error(`Sperre ${path} konnte nicht gesetzt werden`);
}
