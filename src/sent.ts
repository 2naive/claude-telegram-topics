// Bot-sent message bookkeeping, persisted across leader hand-offs.
//
// One record per sent message replaces the three independent in-memory maps
// (topic, owning session, button labels) the leader used to hold: keyed
// together they evict together, and persisting them means reactions keep
// routing, button taps keep their labels, and replies regain exact ownership
// (after the owner re-registers) even when leadership changes mid-flight.
//
// Follows the topics.ts persistence pattern: JSON in STATE_DIR, tmp+rename
// atomic writes, corruption -> start empty. Writes are debounced; stopLeader()
// flushes synchronously before the port is released, so the next leader always
// loads the final state (a hard crash loses at most the debounce window).

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { SENT_FILE } from "./config.ts";

export type SentRecord = {
  topicId: number;
  sessionId: string;
  /** The sender's Claude conversation id. Unlike `sessionId` (minted per
   * server process) it survives a console restart with `--continue`, so a
   * reply still finds its console after the owning sid is gone. */
  claudeSessionId?: string;
  options?: string[];
  at: number;
};

const SENT_LIMIT = 2000;

let sent = new Map<number, SentRecord>();

// Session ids that have re-registered under a new one (old -> new), newest
// last. A message is tracked AFTER the await on Telegram; when its console
// re-registers in that gap, the id captured before the send is already dead
// and remapSentSessions has already run. Live incident: an answer arrived, its
// console re-registered 5 ms later, Telegram confirmed 250 ms after that — the
// record got the dead id, and a reply to that message went to every console on
// the topic. trackSent follows these so a late record lands on the live id.
const RENAMES_LIMIT = 512;
const renames = new Map<string, string>();

/** The id a session goes by now, following its re-registrations. */
function currentSessionId(sid: string): string {
  let cur = sid;
  for (let hops = 0; hops < RENAMES_LIMIT; hops++) {
    const next = renames.get(cur);
    if (next === undefined) break;
    cur = next;
  }
  return cur;
}

// --- persistence ---

// Ownership gate: only the CURRENT leader may touch sent.json. Without it, a
// demoted leader's in-flight handler could schedule a debounced write that
// lands AFTER the successor loaded the file — silently clobbering it (and
// racing over the shared .tmp path). loadSent() (called on winning the port)
// takes ownership; flushSent() (called on releasing it) writes and lets go.
let owner = false;

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function write(): void {
  try {
    const obj: Record<string, SentRecord> = {};
    for (const [k, v] of sent) obj[String(k)] = v;
    const tmp = SENT_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    // Atomic swap. On Windows, renaming over a file another process holds open
    // can throw EPERM — a couple of short blocking retries ride out a reader.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, SENT_FILE);
        return;
      } catch (e) {
        if (attempt >= 2) throw e;
        Bun.sleepSync(25);
      }
    }
  } catch (e) {
    // In-memory state keeps serving; the map just won't survive a hand-off.
    process.stderr.write(`telegram-topics: failed to persist sent.json: ${e}\n`);
  }
}

function schedulePersist(): void {
  if (!owner || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (owner) write();
  }, 1000);
  // A pending write must never hold the process open; flushSent() covers it.
  (persistTimer as { unref?: () => void }).unref?.();
}

/** Final flush + ownership release: call before the control port is released,
 * so the successor loads the final state and no late debounce clobbers it. */
export function flushSent(): void {
  if (!owner) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  write();
  owner = false;
}

function isRecord(v: unknown): v is SentRecord {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as SentRecord).topicId === "number" &&
    typeof (v as SentRecord).sessionId === "string" &&
    ((v as SentRecord).claudeSessionId === undefined ||
      typeof (v as SentRecord).claudeSessionId === "string") &&
    ((v as SentRecord).options === undefined ||
      (Array.isArray((v as SentRecord).options) &&
        (v as SentRecord).options!.every((o) => typeof o === "string")))
  );
}

/** Load the persisted map and take file ownership (leader startup, right
 * after winning the port). Bad entries are skipped; a corrupt file starts
 * empty rather than crashing. */
export function loadSent(): void {
  owner = true;
  sent = new Map();
  renames.clear(); // session ids of the previous leader mean nothing here
  try {
    if (!existsSync(SENT_FILE)) return;
    const parsed: unknown = JSON.parse(readFileSync(SENT_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const entries: Array<[number, SentRecord]> = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (!/^\d+$/.test(k) || !isRecord(v)) continue;
      entries.push([Number(k), v]);
    }
    // Insertion order drives eviction — reconstruct it by age.
    entries.sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
    for (const [k, v] of entries.slice(-SENT_LIMIT)) sent.set(k, v);
  } catch {
    sent = new Map(); // corrupt file — start clean
  }
}

// --- tracking & lookups ---

export function trackSent(
  messageId: number,
  rec: { topicId: number; sessionId: string; claudeSessionId?: string; options?: string[] },
): void {
  // Drop undefined optionals so they don't serialize as noise.
  // The caller's id may predate a re-registration (see `renames`).
  const clean: SentRecord = {
    topicId: rec.topicId,
    sessionId: currentSessionId(rec.sessionId),
    at: Date.now(),
  };
  if (rec.claudeSessionId) clean.claudeSessionId = rec.claudeSessionId;
  if (rec.options) clean.options = rec.options;
  sent.set(messageId, clean);
  if (sent.size > SENT_LIMIT) {
    const drop = sent.size - SENT_LIMIT / 2;
    let i = 0;
    for (const k of sent.keys()) {
      if (i++ >= drop) break;
      sent.delete(k);
    }
  }
  schedulePersist();
}

export function topicForSentMessage(messageId: number): number | undefined {
  return sent.get(messageId)?.topicId;
}

export function sessionForSentMessage(messageId: number): string | undefined {
  return sent.get(messageId)?.sessionId;
}

export function claudeSessionForSentMessage(messageId: number): string | undefined {
  return sent.get(messageId)?.claudeSessionId;
}

/** Read a message's button labels WITHOUT consuming them — used by /edit to
 * re-attach an unanswered keyboard (Telegram drops it on editMessageText). */
export function peekOptions(messageId: number): string[] | undefined {
  return sent.get(messageId)?.options;
}

/** Read a message's button labels and consume them, so an already-answered
 * keyboard stays consumed across a later hand-off. */
export function takeOptions(messageId: number): string[] | undefined {
  const rec = sent.get(messageId);
  if (!rec?.options) return undefined;
  const options = rec.options;
  delete rec.options;
  schedulePersist();
  return options;
}

/** Move message ownership from a re-registered session's old id to its new
 * one, so replies and taps on already-sent messages keep routing to it —
 * including messages still on their way to Telegram, tracked only later. */
export function remapSentSessions(from: string, to: string): void {
  if (from === to) return;
  renames.delete(from); // re-insert: eviction below drops the oldest first
  renames.set(from, to);
  if (renames.size > RENAMES_LIMIT) {
    for (const k of renames.keys()) {
      if (renames.size <= RENAMES_LIMIT) break;
      renames.delete(k);
    }
  }
  let changed = false;
  for (const rec of sent.values()) {
    if (rec.sessionId === from) {
      rec.sessionId = to;
      changed = true;
    }
  }
  if (changed) schedulePersist();
}
