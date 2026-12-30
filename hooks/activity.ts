// Activity hook — reports this session's working/idle state to the
// telegram-topics leader so its topic-name badge (⏳ working / 🟢 ready)
// reflects what Claude is ACTUALLY doing. The Claude Code channel protocol
// carries no working/idle signal, so hooks are the only reliable source for
// console-driven turns.
//
// Wired (hooks/hooks.json): UserPromptSubmit -> "start" (turn boundary — the
// leader resets this console's "spoke this turn" flag and marks working; the
// hook names the console by the conversation id of its payload, so the start
// of one console's turn does not reset another console on the topic); PreToolUse ->
// "working" (re-arms the leader's working-TTL through long turns); Stop ->
// "idle"; StopFailure -> "failed" (an API error aborted the turn — Stop and
// StopFailure are mutually exclusive, so this cleanly flags a failed turn).
//
// CONTRACT: this runs on every prompt and every tool call, so it MUST be
// fire-and-forget — a 2s request budget (twice for a turn boundary when the
// leader times out, see post.ts), all errors swallowed, always exit 0. It
// must never fail a turn. Its own worst case is bounded (git 3s + fetch 2×2s +
// bun startup, ~0.33s idle) and sits well under the hooks.json
// `timeout` (30s), so that timeout only fires when the whole machine is starved
// — a `--continue` console cold-starting a big transcript (2–14s observed) —
// and then waiting beats discarding the signal. The PreToolUse heartbeat is
// `async` (Claude Code doesn't wait for it), so tool calls don't pay its
// startup; the turn-boundary hooks stay synchronous because their ORDER
// matters (start before the turn's first send_message, idle before the next
// start).

import { keyFromCwd } from "../src/projectkey.ts";
import { channelConfigured } from "./port.ts";
import { postToLeader } from "./post.ts";
import { readStdin, sessionIdOf } from "./stdin.ts";

const STATES = new Set(["start", "idle", "failed", "working"]);

async function main(): Promise<void> {
  const arg = process.argv[2];
  const state = STATES.has(arg ?? "") ? arg! : "working";
  // CLAUDE_PROJECT_DIR is the session's project root; keyFromCwd resolves it to
  // the git top-level (the same key the leader registered), so a subdirectory
  // cwd still maps to the right topic. Falls back to process.cwd() on older
  // Claude Code that doesn't export it (hooks run in the project dir anyway).
  const cwd = process.env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
  const project = keyFromCwd(cwd);
  // 6 s per attempt, not 300 ms: a connection filter on the machine (live:
  // Portmaster) adds 185–270 ms to every NEW loopback connection, and at 300 ms
  // a third of the `idle` signals were dropped — topics stayed on ⏳ after the
  // turn. Turn-boundary signals get a second attempt on a failure — a refused
  // connection included where the channel is set up, since it can be transient
  // (post.ts); the `working` heartbeat does not — the next tool call sends
  // another.
  const boundary = state !== "working";
  // Only `start` needs to say which console it is (see the header). The read
  // is bounded: without the id the leader starts the turn for the whole
  // project, as it did before 0.23.4, and a prompt must never wait on stdin.
  const claudeSessionId = state === "start" ? sessionIdOf(await readStdin(1000)) : undefined;
  await postToLeader(
    "/activity",
    { project, state, claudeSessionId },
    { attempts: boundary ? 2 : 1, timeoutMs: 6000, insist: boundary && channelConfigured() },
  );
}

main().finally(() => process.exit(0));
