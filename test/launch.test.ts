// Pins the server launch contract: the start script (what the plugin's
// .mcp.json runs through bun's shell) must carry BUN_JSC_numberOfGCMarkers=1.
// Without it every collection on an idle follower spawns bun's 7 GC helper
// threads afresh (they idle out between ~26 s poll cycles) and each burst
// leaves native memory and a thread handle behind — ~200 MB/h of private
// bytes, 1.5 GB of working set in ~1.5 days (live incident, 0.20.24). The
// option must be set before the VM starts, so it lives in the launch line, not
// in server code — and the launch line must go through bun's shell for the
// `VAR=value cmd` prefix to work on Windows too.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markInstalled, needsInstall } from "../scripts/ensure-deps";

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));

describe("server launch", () => {
  test("the plugin runs the start script through bun's shell", () => {
    const srv = mcp.mcpServers["telegram-topics"];
    expect(srv.command).toBe("bun");
    expect(srv.args).toContain("--shell=bun");
    expect(srv.args[srv.args.length - 1]).toBe("start");
  });

  test("start pins a single GC marker thread", () => {
    expect(pkg.scripts.start).toMatch(/(^|&&\s)BUN_JSC_numberOfGCMarkers=1 bun src\/server\.ts$/);
  });

  // 0.22.3: an unconditional `bun install` in the launch line hit the npm
  // registry on every console start. The launch line may only install through
  // the stamp check.
  test("start does not install dependencies unconditionally", () => {
    expect(pkg.scripts.start).not.toMatch(/\binstall\b/);
    expect(pkg.scripts.start).toMatch(/^bun scripts\/ensure-deps\.ts && /);
  });
});

describe("ensure-deps", () => {
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-deps-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { a: "1" } }));
    writeFileSync(join(dir, "bun.lock"), "lock-1");
    return dir;
  };

  test("installs when node_modules is missing, then not again", () => {
    const dir = fresh();
    try {
      expect(needsInstall(dir)).toBe(true);
      mkdirSync(join(dir, "node_modules"));
      expect(needsInstall(dir)).toBe(true); // present but never stamped (interrupted install)
      markInstalled(dir);
      expect(needsInstall(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reinstalls when the lockfile or declared dependencies change", () => {
    const dir = fresh();
    try {
      mkdirSync(join(dir, "node_modules"));
      markInstalled(dir);
      writeFileSync(join(dir, "bun.lock"), "lock-2");
      expect(needsInstall(dir)).toBe(true);
      markInstalled(dir);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { a: "2" } }));
      expect(needsInstall(dir)).toBe(true);
      markInstalled(dir);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9", dependencies: { a: "2" } }));
      expect(needsInstall(dir)).toBe(false); // a version bump alone is not a dependency change
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
