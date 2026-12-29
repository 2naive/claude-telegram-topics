// A Telegram-driven turn that ends without its answer reaching the leader must
// be noticed. Live incident: the Stop hook's `idle` arrived, its `/mirror` did
// not, and the topic showed 🟢 with no answer and no word about it.
import { describe, expect, test } from "bun:test";
import { createMirrorWatch } from "../src/mirrorwatch.ts";

function harness() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const missing: string[] = [];
  const watch = createMirrorWatch({
    graceMs: 30_000,
    onMissing: (p) => missing.push(p),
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
  return { watch, timers, missing, live };
}

describe("mirror watch", () => {
  test("a turn that ends with no answer is reported after the grace period", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.turnEnded("p");
    expect(h.live().length).toBe(1);
    expect(h.live()[0]!.ms).toBe(30_000);
    expect(h.missing).toEqual([]);
    h.live()[0]!.fn();
    expect(h.missing).toEqual(["p"]);
  });

  test("a mirror that arrives after the idle cancels the check", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.turnEnded("p");
    h.watch.answered("p");
    expect(h.live().length).toBe(0);
    h.timers[0]!.fn(); // a cleared timer that fires anyway reports nothing
    expect(h.missing).toEqual([]);
  });

  test("a mirror that arrives before the idle leaves nothing to check", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.answered("p");
    h.watch.turnEnded("p");
    expect(h.timers.length).toBe(0);
  });

  test("a console-driven turn owes the topic nothing", () => {
    const h = harness();
    h.watch.turnEnded("p");
    expect(h.timers.length).toBe(0);
  });

  test("a repeated idle does not stack checks, and one loss is reported once", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.turnEnded("p");
    h.watch.turnEnded("p");
    expect(h.timers.length).toBe(1);
    h.live()[0]!.fn();
    h.watch.turnEnded("p"); // nothing owed any more
    expect(h.timers.length).toBe(1);
    expect(h.missing).toEqual(["p"]);
  });

  test("a message sent during the grace period still owes its own answer", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.turnEnded("p");
    h.watch.expect("p"); // the user writes again before the check fires
    h.timers[0]!.fn();
    expect(h.missing).toEqual(["p"]);
    h.watch.turnEnded("p"); // the second turn ends, again with no answer
    expect(h.timers.length).toBe(2);
    h.timers[1]!.fn();
    expect(h.missing).toEqual(["p", "p"]);
  });

  test("projects are tracked independently", () => {
    const h = harness();
    h.watch.expect("a");
    h.watch.expect("b");
    h.watch.turnEnded("a");
    h.watch.turnEnded("b");
    h.watch.answered("a");
    for (const t of h.live()) t.fn();
    expect(h.missing).toEqual(["b"]);
  });

  test("dispose cancels pending checks", () => {
    const h = harness();
    h.watch.expect("p");
    h.watch.turnEnded("p");
    h.watch.dispose();
    expect(h.live().length).toBe(0);
    h.watch.turnEnded("p");
    expect(h.timers.length).toBe(1); // nothing owed after dispose
  });
});
