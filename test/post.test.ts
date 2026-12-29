// The hooks' POST to the leader must survive a briefly unreachable leader and
// must record a loss. Live incidents: one 2 s attempt, swallowed error — a
// finished answer never reached Telegram and nothing said why; later, a
// connection that failed without timing out was taken for "no leader" and the
// answer was dropped again, unlogged.
import { describe, expect, test } from "bun:test";
import { postToLeader, type PostDeps } from "../hooks/post.ts";

function timeoutError(): Error {
  const e = new Error("timed out");
  e.name = "TimeoutError";
  return e;
}

// The shapes Bun's fetch really throws (probed on 1.3.12): a plain Error whose
// `code` names the failure.
function refused(): Error {
  return Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
    code: "ConnectionRefused",
  });
}

function reset(): Error {
  return Object.assign(new Error("The socket connection was closed unexpectedly."), {
    code: "ECONNRESET",
  });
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

  test("a connection that breaks without timing out is retried too", async () => {
    const h = harness([reset(), "ok"]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, OPTS, h.deps);
    expect(r).toEqual({ ok: true, attempts: 2 });
    expect(h.calls[1]!.body).toBe(h.calls[0]!.body);
    expect(h.logs).toEqual([
      { event: "hook.post.retried", detail: { path: "/mirror", project: "p", attempts: 2, error: "ECONNRESET" } },
    ]);
  });

  test("a loss names the error that caused it", async () => {
    const h = harness([reset(), reset(), timeoutError()]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, OPTS, h.deps);
    expect(r).toEqual({ ok: false, attempts: 3, error: "TimeoutError" });
    expect(h.logs.length).toBe(1);
    expect(h.logs[0]!.detail).toMatchObject({ path: "/mirror", attempts: 3, error: "TimeoutError" });
  });

  test("insist: a refused connection is retried — the leader may be handing over", async () => {
    const h = harness([refused(), "ok"]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, { ...OPTS, insist: true }, h.deps);
    expect(r).toEqual({ ok: true, attempts: 2 });
    expect(h.sleeps.length).toBe(1);
    expect(h.logs.map((l) => l.event)).toEqual(["hook.post.retried"]);
  });

  test("insist: a port that stays closed is recorded as a loss", async () => {
    const h = harness([refused(), refused(), refused()]);
    const r = await postToLeader("/mirror", { project: "p", text: "hi" }, { ...OPTS, insist: true }, h.deps);
    expect(r).toEqual({ ok: false, attempts: 3, error: "ConnectionRefused" });
    expect(h.logs.map((l) => l.event)).toEqual(["hook.post.lost"]);
    expect(h.logs[0]!.detail).toMatchObject({ error: "ConnectionRefused", chars: 2 });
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
