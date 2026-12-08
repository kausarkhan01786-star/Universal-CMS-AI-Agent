import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { CMS_IDS } from "../capabilities/capability-types.js";
import { acquireWriterLock } from "../utils/writer-lock.js";
import {
  CONNECTION_STATUSES,
  ConnectionRegistryError,
  type ConnectionMetadata,
  type ConnectionMetadataStore,
  type ConnectionMetadataWriter,
} from "./connection-types.js";

const connectionMetadataSchema = z.object({
  id: z.string().uuid(),
  cms: z.enum(CMS_IDS),
  status: z.enum(CONNECTION_STATUSES),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastValidatedAt: z.string().datetime().nullable(),
}).strict();

const legacyConnectionMetadataSchema = z.object({
  id: z.string().uuid(),
  cms: z.enum(CMS_IDS),
  status: z.enum([
    "created",
    "connecting",
    "connected",
    "expired",
    "disconnected",
    "failed",
    "needs_reconnect",
  ]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastValidatedAt: z.string().datetime().nullable(),
}).strict();

const storedMetadataV1Schema = z.object({
  version: z.literal(1),
  connections: z.array(legacyConnectionMetadataSchema),
}).strict();

const storedMetadataV2Schema = z.object({
  version: z.literal(2),
  connections: z.array(connectionMetadataSchema),
}).strict();

export function defaultConnectionMetadataPath(): string {
  const configuredDataDirectory =
    process.env.LOCALAPPDATA ??
    process.env.XDG_DATA_HOME ??
    join(homedir(), ".local", "share");
  const dataDirectory = isAbsolute(configuredDataDirectory)
    ? configuredDataDirectory
    : join(homedir(), ".local", "share");
  return resolve(dataDirectory, "universal-cms-agent", "connections.json");
}

export class JsonFileConnectionMetadataStore implements ConnectionMetadataStore {
  constructor(
    readonly filePath: string = defaultConnectionMetadataPath(),
  ) {
    if (!isAbsolute(filePath)) {
      throw new RangeError("The connection metadata path must be absolute.");
    }
  }

  async openWriter(): Promise<ConnectionMetadataWriter> {
    const directory = dirname(this.filePath);
    let lockPath: string | undefined;
    let lockHandle: Awaited<ReturnType<typeof open>> | undefined;
    const token = randomUUID();
    const lockContents = `${JSON.stringify({ version: 1, pid: process.pid, token })}\n`;

    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const canonicalDirectory = await realpath(directory);
      lockPath = join(canonicalDirectory, ".universal-cms-agent-connections.writer-lock");
      lockHandle = await acquireWriterLock(lockPath, lockContents);
    } catch {
      if (lockHandle) {
        await lockHandle.close().catch(() => undefined);
        if (lockPath) await unlink(lockPath).catch(() => undefined);
      }
      throw writerUnavailableError();
    }

    let closed = false;
    let lockRemoved = false;
    const assertOwnership = async (): Promise<void> => {
      if (closed || !lockPath || !lockHandle) {
        throw writerUnavailableError();
      }
      let currentLock: string;
      try {
        currentLock = await readFile(lockPath, "utf8");
      } catch {
        throw writerUnavailableError();
      }
      if (currentLock !== lockContents) throw writerUnavailableError();
    };

    return {
      load: async () => {
        await assertOwnership();
        return this.loadMetadata();
      },
      save: async (connections) => {
        await assertOwnership();
        await this.saveMetadata(connections);
      },
      close: async () => {
        if (closed) return;
        if (!lockPath) throw writerUnavailableError();
        if (!lockRemoved) {
          const currentLock = await readFile(lockPath, "utf8").catch(() => undefined);
          if (currentLock !== lockContents) throw writerUnavailableError();
          if (lockHandle) {
            await lockHandle.close();
            lockHandle = undefined;
          }
          try {
            await unlink(lockPath);
            lockRemoved = true;
          } catch {
            throw writerUnavailableError();
          }
        }
        closed = true;
      },
    };
  }

  private async loadMetadata(): Promise<readonly ConnectionMetadata[]> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isFileNotFound(error)) return [];
      throw new ConnectionRegistryError(
        "CONNECTION_PERSISTENCE_FAILED",
        "Connection metadata could not be read.",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      throw invalidMetadataError();
    }

    const current = storedMetadataV2Schema.safeParse(parsed);
    if (current.success) {
      assertUniqueConnectionIds(current.data.connections);
      return current.data.connections.map((connection) => ({ ...connection }));
    }

    const legacy = storedMetadataV1Schema.safeParse(parsed);
    if (!legacy.success) throw invalidMetadataError();
    assertUniqueConnectionIds(legacy.data.connections);
    const migrated = legacy.data.connections.map((connection) => ({ ...connection }));
    await this.saveMetadata(migrated);
    return migrated;
  }

  private async saveMetadata(connections: readonly ConnectionMetadata[]): Promise<void> {
    const result = storedMetadataV2Schema.safeParse({
      version: 2,
      connections,
    });
    if (!result.success) throw invalidMetadataError();
    assertUniqueConnectionIds(result.data.connections);
    const payload = result.data;
    const directory = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      handle = await open(temporaryPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.filePath);
    } catch {
      if (handle) await handle.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      throw new ConnectionRegistryError(
        "CONNECTION_PERSISTENCE_FAILED",
        "Connection metadata could not be saved.",
      );
    }
  }
}

function writerUnavailableError(): ConnectionRegistryError {
  return new ConnectionRegistryError(
    "CONNECTION_WRITER_UNAVAILABLE",
    "Connection metadata is owned by another process or writer ownership could not be verified.",
  );
}

function assertUniqueConnectionIds(connections: readonly ConnectionMetadata[]): void {
  const ids = new Set<string>();
  for (const connection of connections) {
    if (ids.has(connection.id)) throw invalidMetadataError();
    ids.add(connection.id);
  }
}

function invalidMetadataError(): ConnectionRegistryError {
  return new ConnectionRegistryError(
    "CONNECTION_METADATA_INVALID",
    "Connection metadata is invalid; no connection state was loaded.",
  );
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT";
}
