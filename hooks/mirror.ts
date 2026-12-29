// Auto-mirror hook — on Stop, posts the turn's FINAL assistant message to the
// project's Telegram topic, byte-for-byte with the console. This replaces the
// old "manually re-send every answer via send_message" convention, which made
// the model retype its reply and drift (dropped steps, reworded, different
// counts — a real risk when the console and the phone must agree).
//
// The leader skips the mirror when the session already sent something itself
// this turn (send_message with buttons, a file, an edit), so interactive turns
// are not double-posted — the model's own message stands.
//
// CONTRACT: fire-and-forget. Mirrors the WHOLE turn — every assistant text block
// the console showed, read from the transcript and joined with blank lines (see
// finalAnswerText), with the Stop payload's last_assistant_message used only to
// backfill the final block when the JSONL write lags behind Stop. Does a bounded
// localhost POST (the leader sends to Telegram asynchronously), retried on a
// failure (see post.ts), always exits 0 — it must never fail a turn.

import { keyFromCwd } from "../src/projectkey.ts";
import { finalAnswerText, turnInboundIds } from "../src/transcript.ts";
import { readTurnTail } from "../src/transcripttail.ts";
import { channelConfigured } from "./port.ts";
import { postToLeader } from "./post.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const raw = await readStdin().catch(() => "");
  let input: {
    transcript_path?: string;
    cwd?: string;
    session_id?: string;
    last_assistant_message?: unknown;
  } = {};
  try {
    input = JSON.parse(raw);
  } catch {
    return; // no hook payload — nothing to mirror
  }
  const transcriptPath = input.transcript_path?.trim();
  if (!transcriptPath) return;

  let text = "";
  // Telegram message ids this turn consumed — tells the leader WHICH turn has
  // just ended (remote /fin closes a console after the turn that ran `fin`).
  let inboundMids: number[] = [];
  try {
    let jsonl: string | undefined;
    const read = (): string => (jsonl ??= readTurnTail(transcriptPath));
    // Reconstruct the whole turn from the transcript, with the payload backfilling
    // the final block (see finalAnswerText). Only the END of the file is read,
    // widened until it holds the turn's start (see transcripttail.ts): a
    // whole-file read crashed Bun outright on a transcript past 2 GiB.
    text = finalAnswerText(input.last_assistant_message, read);
    inboundMids = turnInboundIds(read());
  } catch {
    return; // transcript unreadable — skip silently
  }
  // A turn without text still ended: report it when it consumed a message.
  if (!text.trim() && inboundMids.length === 0) return;

  // Same project key the leader registered (git top-level), so the mirror lands
  // in the right topic even from a subdirectory cwd.
  const cwd = process.env.CLAUDE_PROJECT_DIR?.trim() || input.cwd?.trim() || process.cwd();
  const project = keyFromCwd(cwd);
  // Forward the Claude conversation id so the leader can attribute this answer to
  // the sending session (reply routing) when several consoles share a topic.
  const claudeSessionId = input.session_id?.trim() || undefined;
  // Three 6 s attempts, whatever the failure: a leader that is briefly
  // unreachable must not cost the user the answer. `insist` retries a refused
  // connection too — it can be transient even with a live leader (post.ts) —
  // but only where the channel is set up, so a machine that never runs a
  // leader does not pay three refused connects on every Stop. A retry of a
  // request the leader did receive is harmless: the leader drops a mirror
  // whose text repeats the last one of the turn.
  await postToLeader(
    "/mirror",
    { project, text, claudeSessionId, inboundMids },
    { attempts: 3, timeoutMs: 6000, insist: channelConfigured() },
  );
}

main().finally(() => process.exit(0));
