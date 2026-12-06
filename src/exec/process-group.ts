// Signals to a whole process group. Shell commands and pi are started with `detached: true`, so
// each gets its own group; stopping the group also reaches what they started (npm test, a dev
// server from pi's bash tool, a nested sh). Killing only the leader would leave those running.

/** Grace period between SIGTERM and SIGKILL when a process group is stopped */
export const KILL_GRACE_MS = 5_000;

/** Send a signal to the process group led by pid; false if the group no longer exists */
export function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false; // group already gone
  }
}
