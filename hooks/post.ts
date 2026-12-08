// One bounded POST from a hook to the leader's control port, retried when the
// leader does not answer in time.
//
// Live incident: two consoles finished a turn in the same second; the leader
// was unresponsive for ~2.5 s, one console's `idle` and `/mirror` requests ran
// out their single 2 s budget and were dropped silently — a 4 000-character
// answer never reached Telegram and the topic stayed on ⏳. Nothing recorded
// the loss.
//
// Only a TIMEOUT is retried. A refused connection means no leader is running
// (a plain `claude` session with the plugin installed) — retrying that would
// tax every prompt and every Stop for nothing, so it fails at once.
//
// A request that timed out on our side may still have reached the leader, so a
// retry can deliver twice. Both endpoints tolerate that: `/activity` states are
// idempotent, and the leader drops a `/mirror` whose text repeats the last one
// mirrored this turn (lastMirrored).
import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolvePort, resolveStateDir } from "./port.ts";

export type PostOutcome = { ok: boolean; attempts: number; error?: string };

export type PostDeps = {
  fetch: (url: string, init: RequestInit) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  log: (event: string, detail: Record<string, unknown>) => void;
};

export type PostOptions = {
  attempts: number;
  timeoutMs: number;
  pauseMs?: number;
};

const MAX_LOG_BYTES = 1024 * 1024;

// Appends to the shared client.log. Written here, not via src/clientlog.ts:
// that module imports config.ts, whose load-time side effects are unwanted in
// a per-prompt hook.
export function hookLog(event: string, detail: Record<string, unknown>): void {
  try {
    const file = join(resolveStateDir(), "client.log");
    try {
      if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, file + ".1");
    } catch {
      // no log file yet
    }
    appendFileSync(
      file,
      JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...detail }) + "\n",
    );
  } catch {
    // diagnostics must never break a hook
  }
}

export function isTimeout(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? "";
  return name === "TimeoutError" || name === "AbortError";
}

const realDeps: PostDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: hookLog,
};

export async function postToLeader(
  path: string,
  body: Record<string, unknown>,
  opts: PostOptions,
  deps: PostDeps = realDeps,
): Promise<PostOutcome> {
  const url = `http://127.0.0.1:${resolvePort()}${path}`;
  const payload = JSON.stringify(body);
  const pauseMs = opts.pauseMs ?? 250;
  let error = "";
  let attempt = 0;
  while (attempt < opts.attempts) {
    attempt++;
    try {
      await deps.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      if (attempt > 1) {
        deps.log("hook.post.retried", { path, project: body.project ?? "", attempts: attempt });
      }
      return { ok: true, attempts: attempt };
    } catch (e) {
      error = (e as { name?: string } | null)?.name || String(e);
      if (!isTimeout(e)) return { ok: false, attempts: attempt, error }; // no leader — expected, not logged
      if (attempt < opts.attempts) await deps.sleep(pauseMs);
    }
  }
  // The leader was listening and never answered: the signal is lost. Record it
  // so a missing Telegram answer can be traced to this.
  deps.log("hook.post.lost", {
    path,
    project: body.project ?? "",
    state: body.state,
    chars: typeof body.text === "string" ? body.text.length : undefined,
    attempts: attempt,
    timeoutMs: opts.timeoutMs,
  });
  return { ok: false, attempts: attempt, error };
}
