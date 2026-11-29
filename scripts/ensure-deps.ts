// Runs before the server on every launch (see the `start` script). Installs
// dependencies only when they are missing or the dependency manifest changed
// since the last successful install.
//
// Until 0.22.3 `start` ran `bun install` unconditionally: every console start
// opened a burst of connections to registry.npmjs.org (256 in one minute in a
// firewall log) to conclude "nothing to do" — a network dependency, a start
// delay and a chance to pull a changed package on each launch. Now a stamp in
// node_modules records the manifest the install was made from; a start with a
// matching stamp touches no network.
//
// Node built-ins only: this runs before node_modules is known to exist.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STAMP = join("node_modules", ".deps-stamp");

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Fingerprint of what `bun install` resolves from: lockfile + declared deps. */
export function depsFingerprint(root: string): string {
  let deps = "";
  try {
    const pkg = JSON.parse(read(join(root, "package.json")));
    deps = JSON.stringify([pkg.dependencies ?? {}, pkg.devDependencies ?? {}]);
  } catch {
    // unreadable manifest: fingerprint the lockfile alone
  }
  return createHash("sha256").update(read(join(root, "bun.lock"))).update("\0").update(deps).digest("hex");
}

export function needsInstall(root: string): boolean {
  if (!existsSync(join(root, "node_modules"))) return true;
  return read(join(root, STAMP)).trim() !== depsFingerprint(root);
}

export function markInstalled(root: string): void {
  writeFileSync(join(root, STAMP), depsFingerprint(root) + "\n");
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  if (needsInstall(root)) {
    // stdout belongs to the MCP protocol of the server that starts next:
    // keep the installer's output on stderr.
    const r = Bun.spawnSync([process.execPath, "install", "--no-summary"], {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      windowsHide: true,
    });
    if (r.stdout?.length) process.stderr.write(r.stdout);
    if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
    // Fingerprint after the install: it may have rewritten the lockfile.
    markInstalled(root);
  }
}
