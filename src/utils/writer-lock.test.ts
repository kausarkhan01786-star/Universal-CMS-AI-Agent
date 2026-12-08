import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWriterLock } from "./writer-lock.js";

async function lockPathInTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "writer-lock-"));
  return join(directory, ".writer-lock");
}

test("acquires a fresh lock and writes its contents", async () => {
  const lockPath = await lockPathInTemp();
  const contents = `${JSON.stringify({ version: 1, pid: process.pid, token: "a" })}\n`;
  const handle = await acquireWriterLock(lockPath, contents);
  assert.equal(await readFile(lockPath, "utf8"), contents);
  await handle.close();
});

test("refuses a lock held by a live process", async () => {
  const lockPath = await lockPathInTemp();
  const existing = `${JSON.stringify({ version: 1, pid: process.pid, token: "owner" })}\n`;
  await writeFile(lockPath, existing, "utf8");
  await assert.rejects(
    acquireWriterLock(lockPath, `${JSON.stringify({ version: 1, pid: 1, token: "b" })}\n`),
  );
  assert.equal(await readFile(lockPath, "utf8"), existing);
});

test("recovers a stale lock whose owner process is dead", async () => {
  const lockPath = await lockPathInTemp();
  // A pid that cannot be alive: spawn-free approach using an implausibly
  // large pid is unreliable, so use a child that has already exited.
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid && child.pid > 0);
  const stale = `${JSON.stringify({ version: 1, pid: child.pid, token: "stale" })}\n`;
  await writeFile(lockPath, stale, "utf8");
  const contents = `${JSON.stringify({ version: 1, pid: process.pid, token: "new" })}\n`;
  const handle = await acquireWriterLock(lockPath, contents);
  assert.equal(await readFile(lockPath, "utf8"), contents);
  await handle.close();
});

test("refuses a lock whose owner cannot be verified", async () => {
  const lockPath = await lockPathInTemp();
  await writeFile(lockPath, "not json\n", "utf8");
  await assert.rejects(
    acquireWriterLock(lockPath, `${JSON.stringify({ version: 1, pid: process.pid, token: "x" })}\n`),
  );
  assert.equal(await readFile(lockPath, "utf8"), "not json\n");
});
