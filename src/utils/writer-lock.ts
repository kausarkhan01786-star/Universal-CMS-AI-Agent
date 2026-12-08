import { open, readFile, unlink, type FileHandle } from "node:fs/promises";

/**
 * Acquire an exclusive writer lock file. If a lock file already exists but
 * its recorded owner process is verifiably dead, the stale lock is removed
 * and acquisition retried once. A lock owned by a live process (or one whose
 * owner cannot be verified) is never removed.
 */
export async function acquireWriterLock(
  lockPath: string,
  lockContents: string,
): Promise<FileHandle> {
  try {
    return await createLock(lockPath, lockContents);
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }

  const existing = await readFile(lockPath, "utf8").catch(() => undefined);
  const ownerPid = parseOwnerPid(existing);
  if (ownerPid === undefined || ownerPid === process.pid || isProcessAlive(ownerPid)) {
    throw new Error("Writer lock is held by another process.");
  }

  // Owner process is verifiably stopped: recover the stale lock once.
  await unlink(lockPath).catch(() => undefined);
  return createLock(lockPath, lockContents);
}

async function createLock(lockPath: string, lockContents: string): Promise<FileHandle> {
  const handle = await open(lockPath, "wx", 0o600);
  try {
    await handle.writeFile(lockContents, "utf8");
    await handle.sync();
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
    throw error;
  }
}

function parseOwnerPid(contents: string | undefined): number | undefined {
  if (!contents) return undefined;
  try {
    const parsed: unknown = JSON.parse(contents);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "pid" in parsed &&
      typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return parsed.pid;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled by us.
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}
