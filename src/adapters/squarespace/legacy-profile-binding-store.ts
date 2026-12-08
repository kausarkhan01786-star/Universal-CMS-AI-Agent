import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { ConnectionRegistryError } from "../../connections/connection-types.js";
import { acquireWriterLock } from "../../utils/writer-lock.js";

export interface LegacyProfileBinding {
  readonly connectionId: string;
  readonly profileDigest: string;
}

export interface LegacyProfileBindingStore {
  openWriter(): Promise<LegacyProfileBindingWriter>;
}

export interface LegacyProfileBindingWriter {
  load(): Promise<LegacyProfileBinding | undefined>;
  save(binding: LegacyProfileBinding): Promise<void>;
  close(): Promise<void>;
}

const bindingSchema = z.object({
  version: z.literal(1),
  legacy: z.object({
    connectionId: z.string().uuid(),
    profileDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict();

export class JsonLegacyProfileBindingStore implements LegacyProfileBindingStore {
  constructor(readonly filePath: string) {
    if (!isAbsolute(filePath)) {
      throw new RangeError("The Squarespace profile binding path must be absolute.");
    }
  }

  async openWriter(): Promise<LegacyProfileBindingWriter> {
    const directory = dirname(this.filePath);
    const lockPath = join(directory, ".squarespace-legacy-profile.writer-lock");
    const token = randomUUID();
    const lockContents = `${JSON.stringify({ version: 1, pid: process.pid, token })}\n`;
    let lockHandle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      lockHandle = await acquireWriterLock(lockPath, lockContents);
    } catch {
      if (lockHandle) {
        await lockHandle.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
      }
      throw new ConnectionRegistryError(
        "CONNECTION_WRITER_UNAVAILABLE",
        "Squarespace profile binding is owned by another process or writer ownership could not be acquired.",
      );
    }

    let closed = false;
    const assertOwnership = async (): Promise<void> => {
      if (closed || !lockHandle) {
        throw persistenceError("Squarespace profile binding ownership is unavailable.");
      }
      const current = await readFile(lockPath, "utf8").catch(() => undefined);
      if (current !== lockContents) {
        throw persistenceError("Squarespace profile binding ownership could not be verified.");
      }
    };

    return {
      load: async () => {
        await assertOwnership();
        let contents: string;
        try {
          contents = await readFile(this.filePath, "utf8");
        } catch (error) {
          if (isFileNotFound(error)) return undefined;
          throw persistenceError("Squarespace profile binding could not be read.");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(contents);
        } catch {
          throw persistenceError("Squarespace profile binding is invalid.");
        }
        const result = bindingSchema.safeParse(parsed);
        if (!result.success) throw persistenceError("Squarespace profile binding is invalid.");
        return { ...result.data.legacy };
      },
      save: async (binding) => {
        await assertOwnership();
        const result = bindingSchema.safeParse({ version: 1, legacy: binding });
        if (!result.success) throw persistenceError("Squarespace profile binding is invalid.");
        const current = await readFile(this.filePath, "utf8").catch((error: unknown) => {
          if (isFileNotFound(error)) return undefined;
          throw persistenceError("Squarespace profile binding could not be read.");
        });
        if (current !== undefined) {
          let currentValue: unknown;
          try {
            currentValue = JSON.parse(current);
          } catch {
            throw persistenceError("Squarespace profile binding is invalid.");
          }
          const parsed = bindingSchema.safeParse(currentValue);
          if (
            !parsed.success ||
            parsed.data.legacy.connectionId !== binding.connectionId ||
            parsed.data.legacy.profileDigest !== binding.profileDigest
          ) {
            throw persistenceError("The legacy profile binding cannot be changed automatically.");
          }
          return;
        }

        const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
        let temporaryHandle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          temporaryHandle = await open(temporaryPath, "wx", 0o600);
          await temporaryHandle.writeFile(`${JSON.stringify(result.data, null, 2)}\n`, "utf8");
          await temporaryHandle.sync();
          await temporaryHandle.close();
          temporaryHandle = undefined;
          await rename(temporaryPath, this.filePath);
        } catch {
          if (temporaryHandle) await temporaryHandle.close().catch(() => undefined);
          await unlink(temporaryPath).catch(() => undefined);
          throw persistenceError("Squarespace profile binding could not be saved.");
        }
      },
      close: async () => {
        if (closed) return;
        await assertOwnership();
        await lockHandle!.close();
        lockHandle = undefined;
        try {
          await unlink(lockPath);
        } catch {
          throw persistenceError("Squarespace profile binding ownership could not be released.");
        }
        closed = true;
      },
    };
  }
}

async function canonicalProfileDigest(profileDirectory: string): Promise<string> {
  if (!isAbsolute(profileDirectory)) {
    throw new RangeError("The legacy browser profile must resolve to an absolute path.");
  }
  const canonicalProfile = await realpath(profileDirectory).catch(() => undefined);
  if (!canonicalProfile) {
    throw persistenceError("The existing legacy profile location could not be verified.");
  }
  const identity = process.platform === "win32"
    ? canonicalProfile.toLocaleLowerCase("en-US")
    : canonicalProfile;
  return createHash("sha256").update(identity).digest("hex");
}

function persistenceError(message: string): ConnectionRegistryError {
  return new ConnectionRegistryError("CONNECTION_PERSISTENCE_FAILED", message);
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT";
}

export { canonicalProfileDigest };
