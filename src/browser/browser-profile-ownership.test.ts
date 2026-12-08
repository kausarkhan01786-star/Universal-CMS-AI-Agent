import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acquireBrowserProfileOwnership,
  BrowserProfileOwnership,
} from "./browser-profile-ownership.js";

test("only one concurrent owner can hold a persistent profile lease", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "squarespace-profile-owner-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const profile = join(root, "persistent-profile");
  await mkdir(profile);
  const releaseFirst = await acquireBrowserProfileOwnership(profile);

  await assert.rejects(acquireBrowserProfileOwnership(profile), { code: "BROWSER_PROFILE_IN_USE" });
  await releaseFirst();

  const releaseSecond = await acquireBrowserProfileOwnership(profile);
  await releaseSecond();
});

test("a stale owner marker blocks launch instead of allowing a competing browser", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "squarespace-profile-stale-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const profile = join(root, "persistent-profile");
  await mkdir(profile);
  const marker = `${profile}.mcp-owner`;
  await mkdir(marker);
  await assert.rejects(acquireBrowserProfileOwnership(profile), { code: "BROWSER_PROFILE_IN_USE" });
});

test("profile lease release fails closed if ownership changed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "squarespace-profile-owner-tamper-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const profile = join(root, "persistent-profile");
  await mkdir(profile);
  const release = await acquireBrowserProfileOwnership(profile);
  const ownerFile = join(`${profile}.mcp-owner`, "owner.json");
  const originalOwner = await readFile(ownerFile, "utf8");
  await writeFile(ownerFile, JSON.stringify({ pid: process.pid, token: "foreign-token" }));

  await assert.rejects(release(), { code: "BROWSER_PROFILE_IN_USE" });
  await assert.rejects(acquireBrowserProfileOwnership(profile), { code: "BROWSER_PROFILE_IN_USE" });
  assert.equal(await readFile(ownerFile, "utf8"), JSON.stringify({
    pid: process.pid,
    token: "foreign-token",
  }));
  await writeFile(ownerFile, originalOwner);
  await release();
});

test("runtime profile marker is exclusive and can only be removed by its token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "squarespace-profile-marker-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const profile = join(root, "persistent-profile");
  await mkdir(profile);
  const ownerToken = await BrowserProfileOwnership.writeMarker(profile);

  await assert.rejects(
    BrowserProfileOwnership.writeMarker(profile),
    { code: "BROWSER_LAUNCH_FAILED" },
  );
  await assert.rejects(
    BrowserProfileOwnership.removeMarker(profile, "another-owner"),
    { code: "BROWSER_PROFILE_IN_USE" },
  );
  assert.equal(await BrowserProfileOwnership.hasMarker(profile), true);

  await BrowserProfileOwnership.removeMarker(profile, ownerToken);
  assert.equal(await BrowserProfileOwnership.hasMarker(profile), false);
});

test("stale ownership from a dead process recovers; live ownership blocks", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid && child.pid > 0);

  const root = await mkdtemp(join(tmpdir(), "squarespace-profile-dead-owner-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const profile = join(root, "persistent-profile");
  await mkdir(profile);

  // Runtime marker left by a dead process recovers.
  const markerPath = BrowserProfileOwnership.getMarkerPath(profile);
  await writeFile(markerPath, JSON.stringify({
    pid: child.pid,
    acquiredAt: new Date().toISOString(),
    host: "test",
    token: "stale",
  }));
  const token = await BrowserProfileOwnership.writeMarker(profile);
  await BrowserProfileOwnership.removeMarker(profile, token);

  // Sidecar lock left by a dead process recovers.
  const lockDirectory = `${profile}.mcp-owner`;
  await mkdir(lockDirectory);
  await writeFile(join(lockDirectory, "owner.json"), JSON.stringify({
    pid: child.pid,
    token: "stale",
  }));
  const release = await acquireBrowserProfileOwnership(profile);
  await release();
});
