import { existsSync } from "node:fs";
import { readFile, unlink, writeFile, mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { SquarespaceBrowserError } from "./browser-errors.js";
import { isProcessAlive } from "../utils/writer-lock.js";

export const PROFILE_OWNERSHIP_MARKER_FILE = "browser-profile.owner.json";

export interface BrowserProfileMarkerData {
  pid: number;
  acquiredAt: string;
  host: string;
  token: string;
}

export class BrowserProfileOwnership {
  static getMarkerPath(profileDirectory: string): string {
    return join(profileDirectory, PROFILE_OWNERSHIP_MARKER_FILE);
  }

  static async hasMarker(profileDirectory: string): Promise<boolean> {
    const markerPath = BrowserProfileOwnership.getMarkerPath(profileDirectory);
    return existsSync(markerPath);
  }

  static async assertProfileAvailable(profileDirectory: string): Promise<void> {
    const markerPath = BrowserProfileOwnership.getMarkerPath(profileDirectory);
    if (!existsSync(markerPath)) return;

    // Recover only when the marker's owner process is verifiably dead
    // (e.g. a previous server crashed or was killed). A live or
    // unverifiable owner keeps blocking launch.
    let ownerPid: number | undefined;
    try {
      const parsed = JSON.parse(await readFile(markerPath, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        ownerPid = parsed.pid;
      }
    } catch {
      // Unreadable marker: preserve it and fail closed below.
    }
    if (ownerPid !== undefined && ownerPid !== process.pid && !isProcessAlive(ownerPid)) {
      await unlink(markerPath).catch(() => undefined);
      if (!existsSync(markerPath)) return;
    }

    throw new SquarespaceBrowserError(
      "BROWSER_LAUNCH_FAILED",
      "The persistent browser profile is marked as owned by another Squarespace MCP process. Close any other running MCP server (for example in Kilo Code or another terminal) before retrying. Do not delete the profile to recover a session.",
    );
  }

  static async writeMarker(profileDirectory: string): Promise<string> {
    await BrowserProfileOwnership.assertProfileAvailable(profileDirectory);
    await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
    const markerPath = BrowserProfileOwnership.getMarkerPath(profileDirectory);
    const token = randomUUID();
    const data: BrowserProfileMarkerData = {
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
      host: process.env.COMPUTERNAME || "localhost",
      token,
    };
    try {
      await writeFile(markerPath, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (isAlreadyExistsError(error)) {
        throw new SquarespaceBrowserError(
          "BROWSER_PROFILE_IN_USE",
          "The persistent browser profile is already marked as owned. Stop the owner before retrying; do not remove its marker automatically.",
        );
      }
      throw error;
    }
    return token;
  }

  static async removeMarker(profileDirectory: string, token: string | undefined): Promise<void> {
    if (!token) return;
    const markerPath = BrowserProfileOwnership.getMarkerPath(profileDirectory);
    let data: BrowserProfileMarkerData;
    try {
      data = JSON.parse(await readFile(markerPath, "utf8")) as BrowserProfileMarkerData;
    } catch {
      throw new SquarespaceBrowserError(
        "BROWSER_PROFILE_IN_USE",
        "Browser profile ownership could not be verified; the marker was preserved.",
      );
    }
    if (data.token !== token) {
      throw new SquarespaceBrowserError(
        "BROWSER_PROFILE_IN_USE",
        "Browser profile ownership changed; the marker was preserved.",
      );
    }
    await unlink(markerPath);
  }
}

const processOwners = new Set<string>();

export async function acquireBrowserProfileOwnership(
  profileDirectory: string,
): Promise<() => Promise<void>> {
  const canonicalProfile = await realpath(resolve(profileDirectory));
  const processKey = process.platform === "win32"
    ? canonicalProfile.toLocaleLowerCase("en-US")
    : canonicalProfile;
  const lockDirectory = `${canonicalProfile}.mcp-owner`;
  const ownerFile = `${lockDirectory}/owner.json`;
  const ownershipToken = randomUUID();

  if (processOwners.has(processKey)) {
    throw profileInUseError();
  }
  processOwners.add(processKey);

  let directoryCreated = false;
  try {
    try {
      await mkdir(lockDirectory, { mode: 0o700 });
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      // Recover a sidecar left by a verifiably dead owner process.
      let ownerPid: number | undefined;
      try {
        const parsed = JSON.parse(await readFile(ownerFile, "utf8")) as { pid?: unknown };
        if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
          ownerPid = parsed.pid;
        }
      } catch {
        // Unverifiable owner: fail closed below.
      }
      if (ownerPid === undefined || ownerPid === process.pid || isProcessAlive(ownerPid)) {
        throw error;
      }
      await unlink(ownerFile).catch(() => undefined);
      await rmdir(lockDirectory).catch(() => undefined);
      await mkdir(lockDirectory, { mode: 0o700 });
    }
    directoryCreated = true;
    await writeFile(ownerFile, JSON.stringify({ pid: process.pid, token: ownershipToken }), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    processOwners.delete(processKey);
    if (directoryCreated) {
      try {
        await rmdir(lockDirectory);
      } catch {
        // Leave an unexpected sidecar in place; a later owner must fail closed.
      }
    }
    if (isAlreadyExistsError(error)) {
      throw profileInUseError();
    }
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    const owner = JSON.parse(await readFile(ownerFile, "utf8")) as { token?: string };
    if (owner.token !== ownershipToken) throw profileInUseError();
    await unlink(ownerFile);
    await rmdir(lockDirectory);
    released = true;
    processOwners.delete(processKey);
  };
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function profileInUseError(): SquarespaceBrowserError {
  return new SquarespaceBrowserError(
    "BROWSER_PROFILE_IN_USE",
    "The persistent browser profile is owned by another Squarespace MCP process or has an uncleared ownership marker. Stop the other owner before retrying; do not start a second browser against this profile.",
  );
}
