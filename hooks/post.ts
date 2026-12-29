// One bounded POST from a hook to the leader's control port, retried when the
// request fails.
//
// Live incident 1: two consoles finished a turn in the same second; the leader
// was unresponsive for ~2.5 s, one console's `idle` and `/mirror` requests ran
// out their single 2 s budget and were dropped silently — a 4 000-character
// answer never reached Telegram and the topic stayed on ⏳. Nothing recorded
// the loss.
//
// Live incident 2: an answer's `/mirror` request never reached the leader while
// the `idle` sent in the same second did. The hook exited after 6.2 s — no
// timeout — and logged nothing: only a TIMEOUT was retried, and any other
// failure was taken for "no leader" and dropped. Reproduced afterwards on the
// same machine (a connection filter holds a new process's first loopback
// connection for 1.3–2.2 s): a fresh process's first connect to a LISTENING
// test port came back ConnectionRefused after 2.2 s, and its next attempt
// connected within 60 ms. A refused connection is therefore no proof that
// nobody listens.
//
// So every failure is retried and a final loss is recorded with its error.
// The one exception is a REFUSED connection without `insist`: where no leader
// can exist (the channel is not set up — a plain `claude` session with the
// plugin merely installed) retrying would tax every prompt and every Stop for
// nothing — a refused connect took from 50 ms to 1.9 s there. Callers set
// `insist` where the channel is set up (see channelConfigured in port.ts).
//
// A request that failed on our side may still have reached the leader, so a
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
  /** Retry, and record a loss, even when the connection is refused. */
  insist?: boolean;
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

// What failed, for the log: Bun reports a connection failure as a plain Error
// whose `code` says which ("ConnectionRefused", "ECONNRESET"); a timeout has
// only a name (its `code` is a number).
export function errorTag(e: unknown): string {
  const x = e as { name?: unknown; code?: unknown } | null;
  if (typeof x?.code === "string" && x.code) return x.code;
  if (typeof x?.name === "string" && x.name) return x.name;
  return String(e);
}

// Nothing is listening on the control port.
export function isRefused(e: unknown): boolean {
  const tag = errorTag(e);
  return tag === "ConnectionRefused" || tag === "ECONNREFUSED";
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
        deps.log("hook.post.retried", { path, project: body.project ?? "", attempts: attempt, error });
      }
      return { ok: true, attempts: attempt };
    } catch (e) {
      error = errorTag(e);
      // No leader — expected, not logged.
      if (isRefused(e) && !opts.insist) return { ok: false, attempts: attempt, error };
      if (attempt < opts.attempts) await deps.sleep(pauseMs);
    }
  }
  // The request never got through: the signal is lost. Record it so a missing
  // Telegram answer can be traced to this.
  deps.log("hook.post.lost", {
    path,
    project: body.project ?? "",
    state: body.state,
    chars: typeof body.text === "string" ? body.text.length : undefined,
    attempts: attempt,
    timeoutMs: opts.timeoutMs,
    error,
  });
  return { ok: false, attempts: attempt, error };
}
