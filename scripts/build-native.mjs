import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import os from "node:os";

const TARGET_PLATFORM = "win32";
const TARGET_ARCH = "x64";
const TARGET_NODE_VERSION = "26.8.1";

export async function buildNative() {
  console.log(`[native-build] Checking build environment...`);
  console.log(`[native-build] Platform: ${process.platform} (expected: ${TARGET_PLATFORM})`);
  console.log(`[native-build] Architecture: ${process.arch} (expected: ${TARGET_ARCH})`);
  console.log(`[native-build] Current Node.js: ${process.version} (target: v${TARGET_NODE_VERSION})`);

  if (process.platform !== TARGET_PLATFORM) {
    // The native addon provides Windows single-instance ownership only.
    // On other platforms it is not applicable, so installation must not
    // fail: skip the build and let the runtime use its non-native path.
    console.log(
      `[native-build] Skipping Windows native addon build on '${process.platform}'.`
    );
    return;
  }

  const { default: envPaths } = await import("env-paths");
  const { resolveHeadersDir, validateHeaders } = await import(
    "./resolve-node-headers.mjs"
  );

  if (process.arch !== TARGET_ARCH) {
    console.error(
      `[native-build] ERROR: Addon build requires '${TARGET_ARCH}'. Current architecture is '${process.arch}'.`
    );
    process.exit(1);
  }

  // Resolve matching Node headers directory
  const devDir = process.env.npm_config_devdir
    ? process.env.npm_config_devdir.replace(/^~/, os.homedir())
    : envPaths("node-gyp", { suffix: "" }).cache;
  const headersDir = resolveHeadersDir(TARGET_NODE_VERSION, devDir);

  console.log(`[native-build] Resolved headers directory: ${headersDir}`);

  // Check if headers exist; if not, download them
  if (!existsSync(headersDir)) {
    console.log(`[native-build] Headers not found. Running node-gyp install...`);
    const nodeGypBin = resolve(
      process.cwd(),
      "node_modules",
      ".bin",
      process.platform === "win32" ? "node-gyp.cmd" : "node-gyp"
    );
    const installCmd = existsSync(nodeGypBin) ? `"${nodeGypBin}"` : "npx node-gyp";
    const installResult = spawnSync(
      installCmd,
      ["install", TARGET_NODE_VERSION, "--arch=x64"],
      { shell: true, stdio: "inherit", env: { ...process.env } }
    );
    if (installResult.status !== 0) {
      console.error(`[native-build] ERROR: node-gyp install failed with exit code ${installResult.status}.`);
      process.exit(installResult.status ?? 1);
    }
  }

  // Validate headers
  const validation = validateHeaders(headersDir, TARGET_NODE_VERSION);
  if (!validation.valid) {
    console.error(`[native-build] ERROR: Matching Node headers validation failed:`);
    for (const err of validation.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const thinLtoValue = validation.config?.variables?.enable_thin_lto;
  console.log(`[native-build] Headers config.gypi enable_thin_lto: ${thinLtoValue}`);
  console.log(`[native-build] Headers validated successfully.`);

  // Check if cl.exe is present on PATH
  const clCheck = spawnSync("where.exe", ["cl.exe"], { encoding: "utf8" });
  if (clCheck.status !== 0) {
    console.log("[native-build] Notice: 'cl.exe' was not found on PATH. Attempting node-gyp detection of Visual Studio...");
  }

  const nodeGypBin = resolve(
    process.cwd(),
    "node_modules",
    ".bin",
    process.platform === "win32" ? "node-gyp.cmd" : "node-gyp"
  );

  // Quote the path: install directories may contain spaces
  // (e.g. C:\Users\KAUSAR MIA\...), which cmd.exe would otherwise split.
  const command = existsSync(nodeGypBin) ? `"${nodeGypBin}"` : "npx node-gyp";

  console.log(`[native-build] Executing: ${command} rebuild --arch=x64 --dist-url=https://nodejs.org/dist`);
  const buildResult = spawnSync(
    command,
    ["rebuild", "--arch=x64", "--dist-url=https://nodejs.org/dist"],
    {
      shell: true,
      stdio: "inherit",
      env: {
        ...process.env,
      },
    }
  );

  if (buildResult.status !== 0) {
    const message =
      `[native-build] Native addon build failed with exit code ${buildResult.status}. ` +
      "MSVC compiler, Windows SDK, or Visual Studio Build Tools may be unavailable on this system.";
    if (process.env.REQUIRE_NATIVE_BUILD === "1" || process.env.CI) {
      console.error(`\n${message}`);
      process.exit(buildResult.status ?? 1);
    }
    // The local developer/user machine does not require Visual Studio Build
    // Tools: the addon is compiled and tested on GitHub Actions
    // windows-2022 runners (which set REQUIRE_NATIVE_BUILD=1). Skipping
    // here keeps `npm install` working for end users.
    console.log(`\n${message}`);
    console.log("[native-build] Skipping native addon; continuing without it.");
    return;
  }

  const binaryPath = resolve(process.cwd(), "build", "Release", "instance_ownership.node");
  if (!existsSync(binaryPath)) {
    console.error(`[native-build] ERROR: Build exited cleanly but output binary was not found at: ${binaryPath}`);
    process.exit(1);
  }

  console.log(`[native-build] SUCCESS: Addon built at ${binaryPath}`);
}

buildNative().catch((error) => {
  console.error(`[native-build] BUILD FAILED: ${error?.message ?? error}`);
  process.exit(1);
});
