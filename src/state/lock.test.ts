import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLock } from "./lock.js";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, open: vi.fn(real.open), stat: vi.fn(real.stat) };
});

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "lazycc-lock-"));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("withLock", () => {
  it("runs one holder at a time and removes the lock, even when the work throws", async () => {
    const path = join(dir, "x.json");
    const order: string[] = [];
    const hold = (name: string) =>
      withLock(path, async () => {
        order.push(`${name} in`);
        await new Promise((r) => setTimeout(r, 20));
        order.push(`${name} out`);
      });
    await Promise.all([hold("a"), hold("b")]);
    // Whoever goes first, the other waits until it is out.
    expect(order.map((o) => o.slice(2))).toEqual(["in", "out", "in", "out"]);
    expect(order[0]?.[0]).toBe(order[1]?.[0]);
    await expect(
      withLock(path, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("tries again when the lock goes away before its age is read", async () => {
    const path = join(dir, "x.json");
    await fs.writeFile(`${path}.lock`, "");
    vi.mocked(fs.stat).mockImplementationOnce(async () => {
      await fs.rm(`${path}.lock`);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    const work = vi.fn(async () => {});
    await withLock(path, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it.each([
    ["an hour ago", -3_600_000],
    // A clock set back after a crash, or a lock from a machine whose clock runs ahead.
    ["an hour from now", 3_600_000],
  ])(
    "takes over a lock left %s",
    async (_, offset) => {
      const path = join(dir, "x.json");
      await fs.writeFile(`${path}.lock`, "");
      const when = new Date(Date.now() + offset);
      await fs.utimes(`${path}.lock`, when, when);
      const work = vi.fn(async () => {});
      await withLock(path, work);
      expect(work).toHaveBeenCalledOnce();
    },
    2_000,
  );

  it("takes over a stale lock that another process removed first", async () => {
    const path = join(dir, "x.json");
    await fs.writeFile(`${path}.lock`, "");
    vi.mocked(fs.stat).mockImplementationOnce(async () => {
      await fs.rm(`${path}.lock`);
      return { mtimeMs: 0 } as Awaited<ReturnType<typeof fs.stat>>;
    });
    const work = vi.fn(async () => {});
    await withLock(path, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it("leaves a lock that another waiter took over first", async () => {
    // This waiter found the old lock stale, but by the time it breaks it,
    // another one has replaced it with a fresh lock.
    const path = join(dir, "x.json");
    await fs.writeFile(`${path}.lock`, "");
    vi.mocked(fs.stat).mockImplementationOnce(async () => {
      setTimeout(() => fs.rm(`${path}.lock`), 50);
      return { mtimeMs: 0 } as Awaited<ReturnType<typeof fs.stat>>;
    });
    const work = vi.fn(async () => {
      expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    });
    const started = Date.now();
    await withLock(path, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it("waits while another waiter is breaking a stale lock", async () => {
    const path = join(dir, "x.json");
    await fs.writeFile(`${path}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${path}.lock`, old, old);
    await fs.writeFile(`${path}.lock.lock`, "");
    setTimeout(async () => {
      await fs.rm(`${path}.lock`);
      await fs.rm(`${path}.lock.lock`);
    }, 30);
    const work = vi.fn(async () => {});
    await withLock(path, work);
    expect(work).toHaveBeenCalledOnce();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("removes a breaker left by a process that died while breaking", async () => {
    const path = join(dir, "x.json");
    const old = new Date(Date.now() - 60_000);
    for (const file of [`${path}.lock`, `${path}.lock.lock`]) {
      await fs.writeFile(file, "");
      await fs.utimes(file, old, old);
    }
    const work = vi.fn(async () => {});
    await withLock(path, work);
    expect(work).toHaveBeenCalledOnce();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("passes on an error taking the breaker", async () => {
    const path = join(dir, "x.json");
    await fs.writeFile(`${path}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${path}.lock`, old, old);
    const real = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith(".lock.lock")) {
        throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
      }
      return real(file, ...rest);
    });
    try {
      await expect(withLock(path, async () => {})).rejects.toThrow(/EACCES/);
    } finally {
      vi.mocked(fs.open).mockImplementation(real);
    }
  });

  it("finishes when the lock is already gone after the work", async () => {
    const path = join(dir, "x.json");
    await expect(withLock(path, () => fs.rm(`${path}.lock`))).resolves.toBeUndefined();
  });

  it("passes on an error other than a held lock", async () => {
    await expect(withLock(join(dir, "x".repeat(300)), async () => {})).rejects.toThrow(
      /ENAMETOOLONG/,
    );
  });
});
