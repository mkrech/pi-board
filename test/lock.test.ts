import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { LockError, acquireLock, lockPath, readLock } from "../src/board/lock.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function boardDir(): string {
  const d = mkdtempSync(join(tmpdir(), "pi-board-lock-"));
  dirs.push(d);
  return join(d, ".board");
}

/** PID eines Prozesses, der garantiert nicht mehr läuft */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

describe("Sperre pro Repo", () => {
  it("setzt und gibt die Sperre frei", () => {
    const dir = boardDir();
    const { release, tookOver } = acquireLock(dir);
    assert.equal(tookOver, undefined);
    const info = readLock(lockPath(dir));
    assert.equal(info?.pid, process.pid);
    assert.equal(info?.host, hostname());
    release();
    assert.ok(!existsSync(lockPath(dir)));
  });

  it("verweigert eine zweite Sperre, solange der Halter lebt", () => {
    const dir = boardDir();
    const first = acquireLock(dir);
    assert.throws(() => acquireLock(dir), (err: unknown) => {
      assert.ok(err instanceof LockError);
      assert.match(err.message, new RegExp(`PID ${process.pid}`));
      return true;
    });
    first.release();
  });

  it("übernimmt eine verwaiste Sperre", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    const stale = { pid: deadPid(), host: hostname(), startedAt: 1 };
    writeFileSync(lockPath(dir), JSON.stringify(stale));
    const { release, tookOver } = acquireLock(dir);
    assert.equal(tookOver?.pid, stale.pid);
    assert.equal(readLock(lockPath(dir))?.pid, process.pid);
    release();
  });

  it("übernimmt eine kaputte Sperrdatei", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), "kein json");
    const { release } = acquireLock(dir);
    assert.equal(readLock(lockPath(dir))?.pid, process.pid);
    release();
  });

  it("respektiert eine Sperre von einem anderen Rechner", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), host: "anderer-rechner", startedAt: 1 }));
    assert.throws(() => acquireLock(dir), /anderer-rechner/);
  });

  it("gibt beim Freigeben keine fremde Sperre frei", () => {
    const dir = boardDir();
    const { release } = acquireLock(dir);
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 1, host: "fremd", startedAt: 1 }));
    release();
    assert.equal(readLock(lockPath(dir))?.host, "fremd");
  });
});
