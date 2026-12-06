import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Oracle: a counter. N processes each read it, wait, and write it plus one
// under withLock; if two ever hold the lock at once, one increment is lost.

const lockModule = fileURLToPath(new URL("./lock.ts", import.meta.url));
const N = 12;
const ROUNDS = 3;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lazycc-lock-oracle-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function run(script: string, counter: string, start: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", [script, counter, String(start)], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });
}

describe("withLock across processes", () => {
  it("loses no write when every process finds a stale lock", async () => {
    const script = join(dir, "worker.ts");
    await writeFile(
      script,
      `import { withLock } from ${JSON.stringify(lockModule)};
import { readFile, writeFile } from "node:fs/promises";
const p = process.argv[2]!;
// Start together, so that every process finds the stale lock.
await new Promise((r) => setTimeout(r, Number(process.argv[3]) - Date.now()));
await withLock(p, async () => {
  const n = Number(await readFile(p, "utf8"));
  await new Promise((r) => setTimeout(r, 30));
  await writeFile(p, String(n + 1));
});
`,
    );
    for (let round = 0; round < ROUNDS; round++) {
      const counter = join(dir, `c${round}`);
      await writeFile(counter, "0");
      await writeFile(`${counter}.lock`, "");
      const minuteAgo = new Date(Date.now() - 60_000);
      await utimes(`${counter}.lock`, minuteAgo, minuteAgo);
      const start = Date.now() + 500;
      await Promise.all(Array.from({ length: N }, () => run(script, counter, start)));
      expect(await readFile(counter, "utf8")).toBe(String(N));
    }
  }, 60_000);
});
