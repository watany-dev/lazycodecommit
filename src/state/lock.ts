import { mkdir, open, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** A save takes milliseconds; a lock this old was left by a process that died. */
const STALE_LOCK_MS = 5_000;

/**
 * Runs `work` holding `${path}.lock`, so another lazycc cannot read the file
 * between this one's read and its rename and then overwrite what it wrote.
 * The lock is a file created exclusively; no dependency is needed.
 */
export async function withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await (await open(lock, "wx", 0o600)).close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isStale(lock)) await breakStale(lock);
      else await sleep(5 + Math.random() * 10);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

async function isStale(lock: string): Promise<boolean> {
  const age = await stat(lock).then(
    (s) => Date.now() - s.mtimeMs,
    () => 0,
  );
  // A lock from the future (the clock was set back) would otherwise never age.
  return Math.abs(age) > STALE_LOCK_MS;
}

/**
 * Removes a stale lock. Two waiters can both find it stale; without a lock of
 * its own the slower one would remove the lock the faster one has just made,
 * and both would hold it. Breakers take turns and check the age again, so the
 * slower one sees the fresh lock and waits instead. A breaker's lock left by a
 * process that died is broken the same way, one level up.
 */
function breakStale(lock: string): Promise<void> {
  return withLock(lock, async () => {
    if (await isStale(lock)) await rm(lock, { force: true });
  });
}
