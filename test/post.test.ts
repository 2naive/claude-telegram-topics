// The hooks' POST to the leader must survive a briefly unresponsive leader and
// must record a loss. Live incident: one 2 s attempt, swallowed error — a
// finished answer never reached Telegram and nothing said why.
import { describe, expect, test } from "bun:test";
import { postToLeader, type PostDeps } from "../hooks/post.ts";

function timeoutError(): Error {
  const e = new Error("timed out");
  e.name = "TimeoutError";
  return e;
}

function refused(): Error {
  const e = new Error("connect ECONNREFUSED");
  e.name = "ConnectionRefused";
  return e;
}

function harness(results: Array<"ok" | Error>) {
  const calls: Array<{ url: string; body: string }> = [];
  const sleeps: number[] = [];
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const deps: PostDeps = {
    fetch: async (url, init) => {
      calls.push({ url, body: String(init.body) });
      const r = results[calls.length - 1] ?? "ok";
      if (r !== "ok") throw r;
      return {};
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (event, detail) => logs.push({ event, detail }),
  };
  return { deps, calls, sleeps, logs };
}

const OPTS = { attempts: 3, timeoutMs: 2000 };

describe("postToLeader", () => {
  test("a first-try success sends once and logs nothing", async () => {
    const h = harness(["ok"]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, OPTS, h.deps);
    expect(r).toEqual({ ok: true, attempts: 1 });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mirror$/);
    expect(JSON.parse(h.calls[0]!.body)).toEqual({ project: "p", text: "hi" });
    expect(h.logs).toEqual([]);
  });

  test("a timeout is retried with the same body; the recovery is logged", async () => {
    const h = harness([timeoutError(), "ok"]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, OPTS, h.deps);
    expect(r).toEqual({ ok: true, attempts: 2 });
    expect(h.calls.length).toBe(2);
    expect(h.calls[1]!.body).toBe(h.calls[0]!.body);
    expect(h.sleeps.length).toBe(1);
    expect(h.logs.map((l) => l.event)).toEqual(["hook.post.retried"]);
  });

  test("every attempt timing out is recorded as a loss, without the text itself", async () => {
    const h = harness([timeoutError(), timeoutError(), timeoutError()]);
    const r = await postToLeader("/mirror", { project: "p", text: "secret" }, OPTS, h.deps);
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(3);
    expect(h.calls.length).toBe(3);
    expect(h.logs.length).toBe(1);
    expect(h.logs[0]!.event).toBe("hook.post.lost");
    expect(h.logs[0]!.detail).toMatchObject({ path: "/mirror", project: "p", chars: 6, attempts: 3 });
    expect(JSON.stringify(h.logs[0]!.detail)).not.toContain("secret");
  });

  test("a refused connection (no leader) fails at once: no retry, no pause, no log", async () => {
    const h = harness([refused(), "ok"]);
    const r = await postToLeader("/activity", { project: "p", state: "start" }, OPTS, h.deps);
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(1);
    expect(h.calls.length).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  test("attempts: 1 never retries", async () => {
    const h = harness([timeoutError(), "ok"]);
    const r = await postToLeader(
      "/activity",
      { project: "p", state: "working" },
      { attempts: 1, timeoutMs: 2000 },
      h.deps,
    );
    expect(r.ok).toBe(false);
    expect(h.calls.length).toBe(1);
    expect(h.logs.map((l) => l.event)).toEqual(["hook.post.lost"]);
  });
});
