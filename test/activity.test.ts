// The working-state backstop must not depend on the wall clock: a system time
// step (NTP sync) while an expiry was armed left topics on ⏳ for hours.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createActivityTracker } from "../src/activity.ts";

function harness() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const changes: string[] = [];
  const tracker = createActivityTracker({
    ttlMs: 900_000,
    onChange: (p) => changes.push(p),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const live = () => timers.filter((t) => !t.cleared);
  return { tracker, timers, changes, live };
}

describe("activity tracker", () => {
  test("working arms one expiry; idle cancels it", () => {
    const h = harness();
    h.tracker.set("p", "working");
    expect(h.tracker.isWorking("p")).toBe(true);
    expect(h.live().length).toBe(1);
    expect(h.live()[0]!.ms).toBe(900_000);
    h.tracker.set("p", "idle");
    expect(h.tracker.isWorking("p")).toBe(false);
    expect(h.live().length).toBe(0);
  });

  test("a heartbeat replaces the pending expiry instead of stacking", () => {
    const h = harness();
    h.tracker.set("p", "working");
    h.tracker.set("p", "working");
    h.tracker.set("p", "working");
    expect(h.timers.length).toBe(3);
    expect(h.live().length).toBe(1);
  });

  test("a fired expiry returns to idle whatever the wall clock says", () => {
    const h = harness();
    const realNow = Date.now;
    h.tracker.set("p", "working");
    h.changes.length = 0;
    try {
      // The system time was stepped far back while the timer was armed.
      Date.now = () => realNow() - 3_600_000;
      h.live()[0]!.fn();
    } finally {
      Date.now = realNow;
    }
    expect(h.tracker.isWorking("p")).toBe(false);
    expect(h.changes).toEqual(["p"]);
  });

  test("a stale expiry that fires after being replaced changes nothing", () => {
    const h = harness();
    h.tracker.set("p", "working");
    const stale = h.timers[0]!;
    h.tracker.set("p", "working");
    h.changes.length = 0;
    stale.fn();
    expect(h.tracker.isWorking("p")).toBe(true);
    expect(h.changes).toEqual([]);
  });

  test("projects are independent", () => {
    const h = harness();
    h.tracker.set("a", "working");
    h.tracker.set("b", "working");
    h.live()[0]!.fn();
    expect(h.tracker.isWorking("a")).toBe(false);
    expect(h.tracker.isWorking("b")).toBe(true);
  });

  test("dispose cancels every pending expiry", () => {
    const h = harness();
    h.tracker.set("a", "working");
    h.tracker.set("b", "working");
    h.tracker.dispose();
    expect(h.live().length).toBe(0);
  });
});

describe("activity hook request budget", () => {
  // Live: a connection filter (Portmaster) added 185–270 ms to every new
  // loopback connection; with a 300 ms budget a third of the `idle` signals
  // were dropped and topics stayed on ⏳. The budget must leave real headroom.
  test("the POST to the leader waits at least 2 s per attempt", () => {
    for (const hook of ["activity.ts", "mirror.ts"]) {
      const src = readFileSync(join(import.meta.dir, "..", "hooks", hook), "utf8");
      const budgets = [...src.matchAll(/timeoutMs:\s*(\d[\d_]*)/g)].map((m) =>
        Number(m[1]!.replace(/_/g, "")),
      );
      expect(budgets.length).toBeGreaterThan(0);
      for (const ms of budgets) expect(ms).toBeGreaterThanOrEqual(2000);
    }
  });
});
