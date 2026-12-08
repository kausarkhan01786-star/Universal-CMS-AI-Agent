import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { ConnectionRegistry } from "./connection-registry.js";
import { JsonFileConnectionMetadataStore } from "./connection-metadata-store.js";
import {
  ConnectionRegistryError,
  type ConnectionMetadata,
} from "./connection-types.js";

test("file metadata store treats a missing file as an empty registry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-empty-"));
  let registry: ConnectionRegistry | undefined;
  try {
    const store = new JsonFileConnectionMetadataStore(join(directory, "missing.json"));
    registry = await ConnectionRegistry.open({ store });
    assert.deepEqual(await registry.list(), []);
  } finally {
    if (registry) await registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("file metadata store uses versioned atomic JSON persistence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-file-"));
  const filePath = join(directory, "connections.json");
  let registry: ConnectionRegistry | undefined;
  try {
    const store = new JsonFileConnectionMetadataStore(filePath);
    registry = await ConnectionRegistry.open({ store });
    const connection = await registry.create("squarespace");
    const contents = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(contents.version, 2);
    assert.equal(contents.connections[0].id, connection.id);
    assert.deepEqual(await registry.list(), [connection]);
  } finally {
    if (registry) await registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("file metadata store migrates version 1 records and recovers active sessions safely", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-v1-"));
  const filePath = join(directory, "connections.json");
  const timestamp = new Date().toISOString();
  const connection = {
    id: randomUUID(),
    cms: "squarespace",
    status: "connected",
    createdAt: timestamp,
    updatedAt: timestamp,
    lastValidatedAt: timestamp,
  };
  let registry: ConnectionRegistry | undefined;

  try {
    await writeFile(filePath, JSON.stringify({ version: 1, connections: [connection] }));
    registry = await ConnectionRegistry.open({
      store: new JsonFileConnectionMetadataStore(filePath),
    });
    assert.equal((await registry.get(connection.id)).status, "needs_reconnect");
    const migrated = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(migrated.version, 2);
    assert.equal(migrated.connections[0].status, "needs_reconnect");
  } finally {
    if (registry) await registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("file metadata store rejects relative paths and duplicate IDs", async () => {
  assert.throws(() => new JsonFileConnectionMetadataStore("relative.json"), RangeError);

  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-duplicate-"));
  let writer: Awaited<ReturnType<JsonFileConnectionMetadataStore["openWriter"]>> | undefined;
  try {
    const store = new JsonFileConnectionMetadataStore(join(directory, "connections.json"));
    writer = await store.openWriter();
    const timestamp = new Date().toISOString();
    const connection: ConnectionMetadata = {
      id: randomUUID(),
      cms: "squarespace",
      status: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
      lastValidatedAt: null,
    };
    await assert.rejects(
      writer.save([connection, connection]),
      (error: unknown) => error instanceof ConnectionRegistryError &&
        error.code === "CONNECTION_METADATA_INVALID",
    );
  } finally {
    if (writer) await writer.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("independent registries serialize writers and recover after owner release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-writers-"));
  const filePath = join(directory, "connections.json");
  const firstStore = new JsonFileConnectionMetadataStore(filePath);
  const secondStore = new JsonFileConnectionMetadataStore(filePath);
  let owner: ConnectionRegistry | undefined;

  try {
    const attempts = await Promise.allSettled([
      ConnectionRegistry.open({ store: firstStore }),
      ConnectionRegistry.open({ store: secondStore }),
    ]);
    const opened = attempts.filter((result) => result.status === "fulfilled");
    const rejected = attempts.filter((result) => result.status === "rejected");
    assert.equal(opened.length, 1);
    assert.equal(rejected.length, 1);
    const winner = opened[0];
    assert.ok(winner?.status === "fulfilled");
    owner = winner.value;

    const first = await owner.create("squarespace");
    const loser = rejected[0];
    assert.ok(loser?.status === "rejected");
    assert.ok(loser.reason instanceof ConnectionRegistryError);
    assert.equal(loser.reason.code, "CONNECTION_WRITER_UNAVAILABLE");

    await owner.close();
    owner = undefined;

    const recovered = await ConnectionRegistry.open({ store: secondStore });
    owner = recovered;
    assert.deepEqual(await recovered.list(), [first]);
    const second = await recovered.create("wordpress");
    assert.equal((await recovered.list()).length, 2);
    assert.ok(second.id !== first.id);
  } finally {
    if (owner) await owner.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("separate processes cannot mutate the same metadata directory concurrently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-processes-"));
  const filePath = join(directory, "connections.json");
  const workerPath = resolve(
    process.cwd(),
    "test",
    "fixtures",
    "connection-metadata-writer-worker.mjs",
  );
  const child = spawn(
    process.execPath,
    ["--import", "tsx", workerPath, filePath],
    { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
  );
  const events = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const bufferedEvents: Record<string, unknown>[] = [];
  const waiters = new Map<string, Array<{
    resolve(event: Record<string, unknown>): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>>();
  let diagnostics = "";
  let exited = false;
  const childExit = new Promise<void>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code) => {
      exited = true;
      if (code === 0) {
        resolveExit();
      } else {
        const error = new Error(`Metadata writer worker exited with ${code}. ${diagnostics}`);
        for (const pending of waiters.values()) {
          for (const waiter of pending) {
            clearTimeout(waiter.timer);
            waiter.reject(error);
          }
        }
        waiters.clear();
        rejectExit(error);
      }
    });
  });
  void childExit.catch(() => undefined);
  child.stderr?.on("data", (chunk: Buffer | string) => {
    diagnostics += chunk.toString();
  });
  events.on("line", (line) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    const eventName = String(event.event);
    const pending = waiters.get(eventName) ?? waiters.get("error");
    const waiter = pending?.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(event);
      if (pending?.length === 0) waiters.delete(eventName);
    } else {
      bufferedEvents.push(event);
    }
  });
  const waitForEvent = (eventName: string): Promise<Record<string, unknown>> => {
    const index = bufferedEvents.findIndex((event) =>
      event.event === eventName || event.event === "error"
    );
    if (index >= 0) return Promise.resolve(bufferedEvents.splice(index, 1)[0]!);
    return new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        rejectEvent(new Error(`Timed out waiting for '${eventName}'. ${diagnostics}`));
      }, 15_000);
      const pending = waiters.get(eventName) ?? [];
      pending.push({ resolve: resolveEvent, reject: rejectEvent, timer });
      waiters.set(eventName, pending);
    });
  };

  try {
    const ready = await waitForEvent("ready");
    assert.equal(ready.event, "ready", `Worker failed: ${JSON.stringify(ready)} ${diagnostics}`);
    const competingStore = new JsonFileConnectionMetadataStore(filePath);
    await assert.rejects(
      ConnectionRegistry.open({ store: competingStore }),
      (error: unknown) => error instanceof ConnectionRegistryError &&
        error.code === "CONNECTION_WRITER_UNAVAILABLE",
    );

    child.stdin!.write("close\n");
    const closed = await waitForEvent("closed");
    assert.equal(closed.event, "closed");
    await childExit;

    const recovered = await ConnectionRegistry.open({ store: competingStore });
    assert.equal((await recovered.list()).length, 1);
    await recovered.close();
  } finally {
    if (!exited) {
      child.kill();
      await childExit.catch(() => undefined);
    }
    events.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("live writer lock fails closed; verified-dead stale lock recovers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connection-metadata-stale-lock-"));
  const lockPath = join(directory, ".universal-cms-agent-connections.writer-lock");
  const liveLock = JSON.stringify({ version: 1, pid: process.pid, token: "live-owner" }) + "\n";
  await writeFile(lockPath, liveLock);

  try {
    await assert.rejects(
      ConnectionRegistry.open({
        store: new JsonFileConnectionMetadataStore(join(directory, "connections.json")),
      }),
      (error: unknown) => error instanceof ConnectionRegistryError &&
        error.code === "CONNECTION_WRITER_UNAVAILABLE",
    );
    assert.equal(await readFile(lockPath, "utf8"), liveLock);

    // A lock whose owner process is verifiably dead is recovered automatically.
    const { spawnSync } = await import("node:child_process");
    const child = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(child.pid && child.pid > 0);
    await writeFile(
      lockPath,
      JSON.stringify({ version: 1, pid: child.pid, token: "stale-owner" }) + "\n",
    );
    const recovered = await ConnectionRegistry.open({
      store: new JsonFileConnectionMetadataStore(join(directory, "connections.json")),
    });
    await recovered.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

