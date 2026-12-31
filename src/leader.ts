// Leader: the single process that owns the Telegram bot.
//
// Exactly one getUpdates consumer is allowed per bot token, so exactly one
// session may poll. That session becomes the leader; every other session is a
// follower that reaches the bot through this loopback HTTP control API. The
// leader holds the bot, the poller, the session registry, and does all topic
// routing.

import { Bot, InputFile, GrammyError, type Context } from "grammy";
import { join } from "node:path";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { inboxSubdir, reapInbox } from "./inbox.ts";
import {
  BOT_TOKEN,
  GROUP_CHAT_ID,
  CONTROL_PORT,
  STATE_DIR,
  CONFIG_DIR,
  POLLER_COOLDOWN_FILE,
  VERSION,
} from "./config.ts";
import { isAllowedUser, assertSendable } from "./access.ts";
import {
  knownProjects,
  projectForTopic,
  projectTopicId,
  recreateTopic,
  relinkTopic,
  reloadMap,
  resolveTopic,
  topicName,
} from "./topics.ts";
import { normalizePath } from "./paths.ts";
import { createActivityTracker } from "./activity.ts";
import { channelAllowlistState } from "./allowlist.ts";
import {
  isNewerVersion,
  topicLink,
  parseCallback,
  planRescue,
  pickMirrorOwner,
  pickSpeaker,
  pickReplyOwner,
  partitionConsoles,
  isServiceMessage,
  inboundAttachment,
  permCallbackData,
  sessionHeader,
  startCallbackData,
  truncate,
  withSavedPath,
  richMessageToText,
  withStatusGlyph,
  badgeKey,
  statusGlyph,
  computeTopicStatus,
  type TopicStatus,
  CONTROL_RESPONSE_HEADERS,
  LEADER_IDLE_TIMEOUT_SEC,
  POLL_MAX_SEC,
} from "./routing.ts";
import { channelLostNotice, memWarnNotice } from "./routing.ts";
import {
  flushSent,
  loadSent,
  peekOptions,
  remapSentSessions,
  sessionForSentMessage,
  claudeSessionForSentMessage,
  takeOptions,
  topicForSentMessage,
  trackSent,
} from "./sent.ts";
import { hasGfmTable, normalizeTablesForRich, mdToTelegram, splitTelegram } from "./format.ts";
import { focusConsole } from "./focus.ts";
import { stopSession, type StopOutcome } from "./exit.ts";
import { currentConversationId, finTurnMatches, pickCommandTarget } from "./routing.ts";
import { mirrorChunks, type MirrorIO } from "./mirror.ts";
import { createMirrorWatch } from "./mirrorwatch.ts";
import { createTurnLedger } from "./turnledger.ts";
import { apiRetry } from "./tgretry.ts";
import {
  autostartEnabled,
  spawnSession,
  stopProcessTree,
  isPathAllowed,
  launchRoots,
  projectNameFromPath,
  discoverLaunchable,
} from "./spawn.ts";
import { existsSync } from "node:fs";
import { aliveConsolePidsFor, claudeSessionIdForPid, sessionNameForPid } from "./project.ts";
import { loadHeld, persistHeld, flushHeld } from "./held.ts";
import { log } from "./log.ts";

export type Inbound =
  | { type: "message"; from: string; text: string; messageId: number; ts: number }
  | { type: "callback"; from: string; data: string; messageId: number; ts: number }
  | { type: "reaction"; from: string; emoji: string; messageId: number; ts: number }
  | { type: "permission"; requestId: string; behavior: "allow" | "deny"; messageId: number; ts: number };

type Session = {
  id: string;
  project: string;
  topicId: number;
  label: string;
  queue: Inbound[];
  /** messageIds delivered to THIS session alone (drained from heldInbox,
   * rescued from a dead sibling, or moved on re-register) — siblings have NO
   * copies of these, unlike fan-out deliveries. The reaper must not drop them
   * on the "siblings have their own copies" assumption (live incident: two
   * drained messages died with a never-polling session and were discarded
   * because a sibling registered 0.4 s after the drain). */
  soloMids: Set<number>;
  waiter: ((v: void) => void) | null;
  waiterTimer: ReturnType<typeof setTimeout> | null;
  lastActive: number;
  /** Registration time — delivery confirmation applies only to sessions whose
   * project has not turned since this moment (the fresh-spawn loss window). */
  bornAt: number;
  /** The session's claude process pid (reported at register) — lets /stop and
   * /new end the session remotely. Absent on pre-0.17.0 clients. */
  pid?: number;
  /** The session's Claude Code conversation id (reported at register). Lets the
   * leader attribute an auto-mirrored answer to this session so a reply to it
   * routes back here instead of fanning out. Absent on pre-0.20.3 clients. */
  claudeSessionId?: string;
  /** A memory heads-up was already posted for this session (one per session). */
  memWarned?: boolean;
};

const INBOX_DIR = join(STATE_DIR, "inbox");
mkdirSync(INBOX_DIR, { recursive: true });

const sessions = new Map<string, Session>();
const topicSessions = new Map<number, Set<string>>(); // topicId -> sessionIds

function bindTopic(sid: string, topicId: number): void {
  let set = topicSessions.get(topicId);
  if (!set) topicSessions.set(topicId, (set = new Set()));
  set.add(sid);
}

function unbindTopic(sid: string, topicId: number): void {
  const set = topicSessions.get(topicId);
  if (set) {
    set.delete(sid);
    if (set.size === 0) topicSessions.delete(topicId);
  }
}

// After the topic map changes under live sessions (/relink, /reload-map), move
// every session onto its project's current topic id so routing and badges land
// where the map now points. Returns the number of sessions moved.
function resyncSessionTopics(): number {
  let moved = 0;
  for (const s of sessions.values()) {
    const tid = projectTopicId(s.project);
    if (tid !== undefined && tid !== s.topicId) {
      unbindTopic(s.id, s.topicId);
      s.topicId = tid;
      bindTopic(s.id, tid);
      moved++;
    }
  }
  return moved;
}

function wake(s: Session): void {
  if (s.waiter) {
    const w = s.waiter;
    s.waiter = null;
    // Cancel the long-poll timer we're satisfying early, or it would fire
    // later and clobber a *newer* poll's waiter.
    if (s.waiterTimer) {
      clearTimeout(s.waiterTimer);
      s.waiterTimer = null;
    }
    w();
  }
}

function deliverToSession(sid: string, msg: Inbound): void {
  const s = sessions.get(sid);
  if (!s) {
    log("deliver.drop", { sid, type: msg.type });
    return;
  }
  s.queue.push(msg);
  wake(s);
}

// Messages that arrived for a project with no live session, held until one
// registers. Without this a user messaging a dead topic loses the message
// outright — the Bot API has no history, so it is unrecoverable.
const HELD_MAX = 20;
const HELD_TTL_MS = 30 * 60_000;
const heldInbox = new Map<string, { msgs: Inbound[]; at: number }>(); // projectKey ->

// Rate limit for the "no active session" in-topic notice (and autostart).
const NOTICE_COOLDOWN_MS = 5 * 60_000;
const lastNotice = new Map<number, number>(); // topicId -> ts

function holdInbound(project: string, msg: Inbound): void {
  let held = heldInbox.get(project);
  if (!held) heldInbox.set(project, (held = { msgs: [], at: Date.now() }));
  held.at = Date.now();
  held.msgs.push(msg);
  if (held.msgs.length > HELD_MAX) held.msgs.splice(0, held.msgs.length - HELD_MAX);
  persistHeld(heldInbox); // survive a leader hand-off (see held.ts)
}

/**
 * Route a dead/departing session's undelivered messages. Fan-out copies
 * already sit in the siblings' queues, but a message this session ALONE held
 * (see Session.soloMids) exists nowhere else — hand those to a live sibling,
 * or re-hold everything for the next session when there is none. Dropping
 * them silently loses user input the Bot API cannot recover.
 */
function rescueOrphans(
  project: string,
  topicId: number,
  orphans: Inbound[],
  isSolo: (m: Inbound) => boolean,
): void {
  if (orphans.length === 0) return;
  const siblings = [...(topicSessions.get(topicId) ?? [])].filter((sid) => sessions.has(sid));
  const plan = planRescue(orphans, siblings.length > 0, isSolo);
  if (plan.hold.length > 0) {
    for (const m of plan.hold) holdInbound(project, m);
    void postNoSessionNotice(topicId, project);
  }
  if (plan.reroute.length > 0) {
    const target = sessions.get(siblings[0]!)!;
    for (const m of plan.reroute) {
      target.soloMids.add(m.messageId);
      deliverToSession(target.id, m);
    }
    log("deliver.rescued", { project, sid: target.id, count: plan.reroute.length });
  }
}

// Fresh leadership starts with an EMPTY session registry: existing sessions
// re-register within one poll cycle (≤ ~30 s), but a message arriving before
// that made autostart spawn a console for a project whose session was alive
// all along — a duplicate resuming the same conversation (live incident).
// During the grace window messages are held and the spawn is deferred; if the
// session re-registers meanwhile, the held queue drains to it and no console
// is spawned.
const AUTOSTART_GRACE_MS = 45_000;
const deferredAutostarts = new Set<ReturnType<typeof setTimeout>>();

// A console younger than this is still BOOTING (starting up, about to register)
// — stacking a spawn on it would duplicate the conversation, so autostart waits.
// Older than this AND still unregistered (autostart only runs with no registered
// session) means a stale ZOMBIE — deaf/wedged and not recovering — which must be
// cleared, not deferred to (live incident: hh held a message behind an 11-day
// silent console because the guard blocked on ANY alive pid).
const CONSOLE_BOOT_MS = 120_000;

// Spawn a console for `project`. A BOOTING console (young, about to register)
// blocks the spawn to avoid a duplicate conversation. A stale ZOMBIE (alive but
// long unregistered and silent — records with no recent start) is killed first,
// then the spawn proceeds, so a wedged console can't strand the topic forever.
// Returns "skipped" when a booting console blocks, else the spawnSession result.
function autostartSpawn(project: string): "skipped" | string | null {
  const { booting, zombies } = partitionConsoles(
    aliveConsolePidsFor(project),
    Date.now(),
    CONSOLE_BOOT_MS,
  );
  if (booting.length > 0) {
    log("session.autostart.skip", { project, bootingPids: booting.map((c) => c.pid).join(",") });
    return "skipped";
  }
  for (const z of zombies) {
    const killed = stopProcessTree(z.pid);
    log("session.zombie.killed", { project, pid: z.pid, killed });
  }
  return spawnSession(project, topicName(project), true);
}

async function postNoSessionNotice(topicId: number, project: string): Promise<void> {
  const now = Date.now();
  if (now - (lastNotice.get(topicId) ?? 0) < NOTICE_COOLDOWN_MS) return;
  lastNotice.set(topicId, now);
  let note = "📴 No active session for this project — message queued.";
  if (autostartEnabled()) {
    const sinceLead = now - leaderSince;
    if (sinceLead < AUTOSTART_GRACE_MS) {
      note =
        "📴 No active session — message queued. The leader just changed; giving existing sessions a moment to reconnect before starting one…";
      const timer = setTimeout(() => {
        deferredAutostarts.delete(timer);
        if ((topicSessions.get(topicId)?.size ?? 0) > 0) return; // it reconnected
        if (!heldInbox.has(project)) return; // nothing left to deliver
        const r = autostartSpawn(project);
        log("session.autostart.deferred", {
          project,
          error: r === "skipped" ? "skipped: live console" : (r ?? ""),
        });
      }, AUTOSTART_GRACE_MS - sinceLead);
      deferredAutostarts.add(timer);
    } else {
      // Known project waking up (reboot/crash recovery) — resume its conversation.
      const r = autostartSpawn(project);
      note =
        r === "skipped"
          ? "📴 No active session registered — but a console is already running for this project; giving it a moment to reconnect…"
          : r
            ? `📴 No active session — message queued. Autostart failed: ${r}`
            : "📴 No active session — message queued. 🚀 Starting one…";
    }
  }
  await bot.api
    .sendMessage(GROUP_CHAT_ID, note, {
      message_thread_id: topicId,
      reply_markup: autostartEnabled()
        ? undefined
        : {
            inline_keyboard: [
              [{ text: "▶️ Start session", callback_data: startCallbackData(topicId) }],
            ],
          },
    })
    .catch(() => {});
}

// --- Delivery confirmation for fresh sessions -------------------------------
//
// A channel push into a claude that is still starting is fire-and-forget and
// can vanish: the readiness gate narrows the window but cannot close it (the
// MCP layer answers pings before the app is ready to surface messages). The
// plugin's own turn hooks are the app-level truth: a turn posts /activity.
// So when messages are handed to a session that has NEVER turned since it
// registered and no activity follows, re-queue them; after the retries post an
// honest notice instead of staying silent — the failure mode this closes was
// "console opens, message never appears, nothing anywhere says why".
const CONFIRM_TIMEOUT_MS = 45_000;
const CONFIRM_MAX_REDELIVERIES = 2;
const lastActivityAt = new Map<string, number>(); // project -> last /activity ts
type PendingConfirm = {
  sid: string;
  msgs: Inbound[];
  /** messageIds that were solo in the session at arm time (see
   * Session.soloMids) — the session may be gone when the timer fires. */
  solo: Set<number>;
  redeliveries: number;
  timer: ReturnType<typeof setTimeout>;
};
const pendingConfirm = new Map<string, PendingConfirm>(); // project ->

function clearPendingConfirm(project: string): void {
  const p = pendingConfirm.get(project);
  if (!p) return;
  clearTimeout(p.timer);
  pendingConfirm.delete(project);
}

function armPendingConfirm(s: Session, msgs: Inbound[]): void {
  if (msgs.length === 0) return;
  const project = s.project;
  // Skip only when the project is provably MID-TURN right now (hook activity
  // since this session registered, recent, and the badge agrees): re-arming
  // there risks double-delivery, and the queued message legitimately surfaces
  // after the turn. Everything else arms — including sessions that HAVE turned
  // from the console but run without the channel half (flagless launch, live
  // incident: delivered messages vanished with no retry and no notice because
  // console turns made the session look healthy). The badge check alone can't
  // be trusted here: the leader optimistically flips it to "working" for
  // routed messages, which must not mask a deaf fresh session.
  const last = lastActivityAt.get(project) ?? 0;
  const midTurn =
    last >= s.bornAt &&
    Date.now() - last < 120_000 &&
    topicStatusOf(project) === "working";
  if (midTurn) return;
  const soloOf = (list: Inbound[]): number[] =>
    list.filter((m) => s.soloMids.has(m.messageId)).map((m) => m.messageId);
  const existing = pendingConfirm.get(project);
  if (existing) {
    existing.msgs.push(...msgs);
    for (const mid of soloOf(msgs)) existing.solo.add(mid);
    return;
  }
  pendingConfirm.set(project, {
    sid: s.id,
    msgs: [...msgs],
    solo: new Set(soloOf(msgs)),
    redeliveries: 0,
    timer: setTimeout(() => confirmTimeout(project), CONFIRM_TIMEOUT_MS),
  });
}

function confirmTimeout(project: string): void {
  const p = pendingConfirm.get(project);
  if (!p) return;
  const s = sessions.get(p.sid);
  if (!s) {
    // The holder died with the messages — same recovery as the reaper: solo
    // messages go to a live sibling, everything is re-held when there is none.
    // (The reaper folds a reaped session's pendingConfirm into its own rescue,
    // so this fires only for holders gone by other paths, e.g. /unregister.)
    pendingConfirm.delete(project);
    const tid = projectTopicId(project);
    if (tid !== undefined) {
      rescueOrphans(project, tid, p.msgs, (m) => p.solo.has(m.messageId));
    }
    return;
  }
  if (p.redeliveries >= CONFIRM_MAX_REDELIVERIES) {
    pendingConfirm.delete(project);
    log("deliver.unconfirmed", { project, sid: p.sid, count: p.msgs.length });
    const tid = projectTopicId(project);
    if (tid !== undefined) {
      // Name the deterministic cause when there is one: a session launched
      // with --channels while the plugin is not allowlisted can NEVER surface
      // inbound — "resend the message" would be false hope.
      const allow = channelAllowlistState();
      const note = allow.ok
        ? "⚠️ The session has not picked the message up. If it is still starting it may catch up; if it was launched without the channels flag (a plain `claude`), it can never receive — close that console and relaunch from here (▶️ button / autostart), then resend."
        : "⚠️ The session cannot receive messages: the plugin is not on the channels allowlist, so --channels loads it without the inbound half. On the machine run /telegram-topics:allowlist (one admin prompt), or launch with --dangerously-load-development-channels, then restart the session.";
      void bot.api
        .sendMessage(GROUP_CHAT_ID, note, { message_thread_id: tid })
        .catch(() => {});
    }
    return;
  }
  p.redeliveries++;
  p.timer = setTimeout(() => confirmTimeout(project), CONFIRM_TIMEOUT_MS);
  log("deliver.retry", { project, sid: p.sid, count: p.msgs.length, attempt: p.redeliveries });
  s.queue.push(...p.msgs);
  wake(s);
}

function deliver(topicId: number, msg: Inbound): void {
  const set = topicSessions.get(topicId);
  if (!set || set.size === 0) {
    // Hold real messages for the next session; taps/reactions belong to
    // whatever session posted the message and are meaningless later.
    const project = projectForTopic(topicId);
    log("deliver.none", { topic: topicId, type: msg.type, held: !!project && msg.type === "message" });
    if (project && msg.type === "message") {
      holdInbound(project, msg);
      refreshTopicStatus(project); // 📥 queued, no session
      void postNoSessionNotice(topicId, project);
    }
    return;
  }
  for (const sid of set) deliverToSession(sid, msg);
}

// "typing…" tells the phone a routed message reached a live session AND that
// Claude is still working. Telegram's chat action expires in ~5s and never
// shows in the topic LIST, so it is re-asserted every ~4.5s for the duration of
// a turn (cleared the moment the session emits output — sending a message
// already clears the indicator, so leaving the pump on would re-raise a phantom
// "typing"). List-level liveness is carried separately by the topic-name badge.
const TYPING_REFRESH_MS = 4500;
const TYPING_MAX_MS = 5 * 60_000; // safety cap: a turn that never replies stops here
const typingUntil = new Map<number, number>(); // topicId -> deadline
let typingTimer: ReturnType<typeof setInterval> | null = null;

function emitTyping(topicId: number): void {
  void bot.api
    .sendChatAction(GROUP_CHAT_ID, "typing", { message_thread_id: topicId })
    .catch(() => {});
}

function pumpTyping(): void {
  const now = Date.now();
  for (const [topicId, until] of typingUntil) {
    if (now >= until || (topicSessions.get(topicId)?.size ?? 0) === 0) {
      typingUntil.delete(topicId);
      continue;
    }
    emitTyping(topicId);
  }
  if (typingUntil.size === 0 && typingTimer) {
    clearInterval(typingTimer);
    typingTimer = null;
  }
}

function startTyping(topicId: number): void {
  const fresh = !typingUntil.has(topicId);
  typingUntil.set(topicId, Date.now() + TYPING_MAX_MS);
  if (fresh) emitTyping(topicId); // show immediately, don't wait for a refresh tick
  if (!typingTimer) {
    typingTimer = setInterval(pumpTyping, TYPING_REFRESH_MS);
    typingTimer.unref?.();
  }
}

function stopTyping(topicId: number): void {
  typingUntil.delete(topicId);
}

// Topic-name status badge (⏳ working / 🟢 ready / 🔔 needs-you / 📥 queued /
// 💤 no-session) — the only per-topic signal Telegram renders in the topic
// LIST. Opt out with TG_TOPICS_STATUS_ICONS=0.
const STATUS_ICONS = process.env.TG_TOPICS_STATUS_ICONS !== "0";
// Applied badge per topic, as badgeKey(status, liveSessionCount): the name also
// carries ` ×N` when 2+ consoles serve the topic.
const topicStatusNow = new Map<number, string>();

// Per-project working/idle, fed by the activity hook (UserPromptSubmit +
// PreToolUse -> working, Stop -> idle) and by the leader itself for Telegram
// turns. The channel protocol carries no such signal, so this is the only way
// to tell "Claude is working" from "session idle". A working entry carries a
// TTL re-armed by every PreToolUse heartbeat: if a Stop is ever missed (crash),
// the badge falls back to 🟢 ready rather than a stuck ⏳ that lies.
// Working-state backstop, NOT the primary idle signal. Stop/StopFailure hooks
// return the badge to idle at turn end reliably (verified live), so this only
// catches turns that fire no terminal hook at all — an Esc-interrupt, a hang, a
// hard crash. It must therefore exceed the longest hook-less stretch of a real
// turn (a long final generation after the last tool call fires no PreToolUse
// heartbeat); 2 min tripped mid-turn and flipped a busy topic to 🟢 before its
// reply landed. 15 min never trips on real work; a genuine hang clears within it.
const ACTIVITY_TTL_MS = 900_000;
// State + expiry live in src/activity.ts (timer-only, no wall clock).
const activityTracker = createActivityTracker({
  ttlMs: ACTIVITY_TTL_MS,
  onChange: (project) => refreshTopicStatus(project),
});

function activeWorking(project: string): boolean {
  return activityTracker.isWorking(project);
}

function setActivity(project: string, state: "working" | "idle"): void {
  activityTracker.set(project, state);
}

// A turn aborted with an API/model error (StopFailure hook, mutually exclusive
// with Stop). The session returns to idle/ready — but a silent 🟢 would HIDE
// the failure, so post an alert (short cooldown against error storms). This is
// the only reliable failure signal: the channel protocol carries none, Stop
// fires only on success, and interrupts/hangs/crashes fire no hook at all.
const FAILURE_NOTICE_COOLDOWN_MS = 20_000;
const lastFailureNotice = new Map<number, number>();
function notifyTurnFailed(project: string): void {
  setActivity(project, "idle"); // the turn is over; the session now awaits a retry
  mirrorWatch.answered(project); // no answer is coming — the alert below says why
  const topicId = projectTopicId(project);
  if (topicId === undefined) return;
  const now = Date.now();
  if (now - (lastFailureNotice.get(topicId) ?? 0) < FAILURE_NOTICE_COOLDOWN_MS) return;
  lastFailureNotice.set(topicId, now);
  void bot.api
    .sendMessage(
      GROUP_CHAT_ID,
      "⚠️ The last turn ended with an API/model error — the session is idle. Resend the message or retry in the terminal.",
      { message_thread_id: topicId },
    )
    .catch(() => {});
}

// A session's MCP server exited while its console is still running: that
// console has silently lost Telegram (no inbound, no mirror) and Claude Code
// never restarts a dead MCP server. Say so in the topic — this class of outage
// was invisible until the user noticed the silence (live: four sessions over
// two days, the last one the leader, leaving the whole bridge deaf). Checked a
// few seconds after the goodbye: a console closing normally is gone by then,
// and a plugin reload has registered its replacement server (same pid).
const CHANNEL_LOST_GRACE_MS = 8_000;
const CHANNEL_LOST_COOLDOWN_MS = 5 * 60_000;
const lastChannelLostNotice = new Map<number, number>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

function scheduleChannelLostCheck(
  pid: number,
  project: string,
  topicId: number,
  label: string,
  reason: string,
): void {
  const t = setTimeout(() => {
    if (!pidAlive(pid)) return; // the console closed normally
    for (const x of sessions.values()) if (x.pid === pid) return; // replaced (reload)
    log("session.deaf", { project, pid, reason });
    const now = Date.now();
    if (now - (lastChannelLostNotice.get(topicId) ?? 0) < CHANNEL_LOST_COOLDOWN_MS) return;
    lastChannelLostNotice.set(topicId, now);
    void bot.api
      .sendMessage(GROUP_CHAT_ID, channelLostNotice(label, reason), {
        message_thread_id: topicId,
      })
      .catch(() => {});
  }, CHANNEL_LOST_GRACE_MS);
  (t as { unref?: () => void }).unref?.();
}

// A permission relay pending for any session on this project's topic → 🔔.
function hasPendingPermission(project: string): boolean {
  for (const p of pendingPermissions.values()) {
    if (sessions.get(p.sessionId)?.project === project) return true;
  }
  return false;
}

function topicStatusOf(project: string): TopicStatus {
  const tid = projectTopicId(project);
  const hasSession = tid !== undefined && (topicSessions.get(tid)?.size ?? 0) > 0;
  return computeTopicStatus({
    hasSession,
    working: activeWorking(project),
    queued: (heldInbox.get(project)?.msgs.length ?? 0) > 0,
    attention: hasPendingPermission(project),
  });
}

// editForumTopic is rate-limited, and a working↔ready flip happens every turn.
// Debounce+coalesce per topic so a burst of transitions (or a quick micro-turn)
// costs one edit carrying the LATEST state, never a flood.
const STATUS_DEBOUNCE_MS = 600;
// Every rename posts a "topic renamed" service message into the topic, so a
// working↔ready flip per turn is two lines of noise — unbearable for recurring
// loop/monitor ticks. The ⏳ badge is therefore applied LAZILY: only a turn
// still running after this hold ever renames the topic; a shorter turn's
// target returns to ready before the timer fires and the edit coalesces into
// a no-op (no rename at all). Ready/🔔/📥 keep the fast debounce — they are
// user-facing state and must not wait behind a pending working hold.
const WORKING_APPLY_DELAY_MS = 120_000;
const statusTimers = new Map<
  number,
  { timer: ReturnType<typeof setTimeout>; delay: number }
>();
const statusTarget = new Map<number, { status: TopicStatus; count: number }>();

function refreshTopicStatus(project: string): void {
  if (!STATUS_ICONS) return;
  const topicId = projectTopicId(project);
  if (topicId === undefined) return;
  const status = topicStatusOf(project);
  const count = topicSessions.get(topicId)?.size ?? 0;
  const key = badgeKey(status, count);
  statusTarget.set(topicId, { status, count });
  const delay = status === "working" ? WORKING_APPLY_DELAY_MS : STATUS_DEBOUNCE_MS;
  const pending = statusTimers.get(topicId);
  if (pending) {
    // A pending edit reads the latest target when it fires. Re-arm only when
    // the new target deserves a FASTER apply than the pending one (a working
    // hold superseded by ready/🔔); never stretch an already-armed timer.
    if (delay >= pending.delay) return;
    clearTimeout(pending.timer);
    statusTimers.delete(topicId);
  } else if (topicStatusNow.get(topicId) === key) {
    return;
  }
  const timer = setTimeout(() => {
    statusTimers.delete(topicId);
    const want = statusTarget.get(topicId);
    if (want === undefined) return;
    const wantKey = badgeKey(want.status, want.count);
    if (topicStatusNow.get(topicId) === wantKey) return;
    topicStatusNow.set(topicId, wantKey);
    log("badge", { topicId, status: want.status, sessions: want.count });
    void bot.api
      .editForumTopic(GROUP_CHAT_ID, topicId, {
        name: withStatusGlyph(topicName(project), want.status, want.count),
      })
      .catch((e) => {
        // TOPIC_NOT_MODIFIED just means the name already carries this glyph — our
        // in-memory cache resets on a leader hand-off, so the first edit per topic
        // can no-op. That is success, not a failure worth logging.
        if (!String(e).includes("TOPIC_NOT_MODIFIED"))
          log("badge.fail", { topicId, error: String(e) });
      });
  }, delay);
  timer.unref?.();
  statusTimers.set(topicId, { timer, delay });
}

// Recent inbound (user-sent) message ids per topic, so /react can acknowledge
// the user's own messages — the natural "seen 👍" gesture. Bounded ring.
const INBOUND_TRACK_MAX = 500;
const inboundTopic = new Map<number, number>(); // messageId -> topicId
function trackInbound(messageId: number, topicId: number): void {
  inboundTopic.set(messageId, topicId);
  if (inboundTopic.size > INBOUND_TRACK_MAX) {
    const oldest = inboundTopic.keys().next().value;
    if (oldest !== undefined) inboundTopic.delete(oldest);
  }
}

// --- Telegram bot ---

// Constructed lazily by the leader only (grammy throws on an empty token, and
// followers never touch Telegram directly).
let bot!: Bot;
let botRunning = false;

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // Telegram bot download limit
const DOWNLOAD_TIMEOUT_MS = 15_000;

function inGroup(chatId: unknown): boolean {
  return String(chatId) === String(GROUP_CHAT_ID);
}

async function downloadFile(
  fileId: string,
  filename: string,
  topicId: number,
): Promise<string | null> {
  // Bounded: an unbounded fetch here blocks the single poller for ALL topics,
  // since grammy awaits each update's middleware sequentially.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const f = await bot.api.getFile(fileId);
    const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${f.file_path}`;
    const resp = await fetch(url, { signal: ac.signal });
    if (!resp.ok) return null;
    if (Number(resp.headers.get("content-length") ?? "0") > MAX_DOWNLOAD_BYTES) {
      return null;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    // Unicode-aware: \w would collapse any non-ASCII (e.g. Cyrillic) name to "_".
    const safe = filename.replace(/[^\p{L}\p{N}.\-]+/gu, "_");
    // Per-topic subdir (inbox.ts): a session is only handed `saved:` paths under
    // its own topic's folder, so another topic's attachments are not sitting
    // next to the one file it was told to open (cross-topic read incident).
    const path = join(inboxSubdir(INBOX_DIR, topicId), `${fileId}_${safe}`);
    writeFileSync(path, buf);
    return path;
  } catch {
    return null; // includes AbortError on timeout
  } finally {
    clearTimeout(timer);
  }
}

// Uptime for /status; reset each time this process wins the port.
let leaderSince = Date.now();

function statusText(): string {
  const up = Math.round((Date.now() - leaderSince) / 60_000);
  const lines = [
    `🤖 telegram-topics v${VERSION} — leader pid ${process.pid}, up ${up} min`,
    `sessions: ${sessions.size}`,
  ];
  const projects = knownProjects();
  if (projects.length === 0) {
    lines.push("(no bridged projects yet)");
    return lines.join("\n");
  }
  // Every bridged project with its status, so the overview answers "which
  // projects is Claude working on, which are idle, which are off".
  for (const project of projects) {
    const tid = projectTopicId(project);
    const status = topicStatusOf(project);
    const live = tid !== undefined ? topicSessions.get(tid)?.size ?? 0 : 0;
    const queued = heldInbox.get(project)?.msgs.length ?? 0;
    let detail: string;
    if (status === "queued") {
      detail = `${queued} queued, no session`;
    } else if (live > 0) {
      const labels = [...(topicSessions.get(tid!) ?? [])]
        .map((sid) => sessions.get(sid)?.label ?? sid)
        .join(", ");
      detail = `${live} session(s)${labels ? ": " + labels : ""}`;
    } else {
      detail = "no session";
    }
    lines.push(`${statusGlyph(status)} ${topicName(project)} — ${detail}`);
  }
  lines.push("");
  lines.push("⏳ working · 🟢 ready · 🔔 needs you · 📥 queued · 💤 no session");
  return lines.join("\n");
}

function startKeyboard(): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  const seen = new Set<number>();
  for (const project of knownProjects()) {
    const tid = projectTopicId(project);
    if (tid === undefined || seen.has(tid)) continue;
    seen.add(tid);
    const live = topicSessions.get(tid)?.size ?? 0;
    rows.push([
      {
        text: live > 0 ? `${topicName(project)} (${live} live)` : topicName(project),
        callback_data: startCallbackData(tid),
      },
    ]);
    if (rows.length >= 20) break;
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}

// The leader answers /status and /start itself — they must work precisely when
// no session is alive to answer. Both work from any topic AND from the General
// topic (which carries no thread id and is otherwise ignored).
// Launch a brand-new project (not yet in topics.json) by path — the /start
// <path> form. Gated by isPathAllowed (default-deny; opt in with
// TG_TOPICS_LAUNCH_ROOTS) because launching an arbitrary directory from a chat
// message is remote code-exec.
async function startByPath(
  rawPath: string,
  thread: { message_thread_id?: number },
): Promise<void> {
  const say = (text: string): Promise<unknown> =>
    bot.api.sendMessage(GROUP_CHAT_ID, text, thread).catch(() => {});
  if (!isPathAllowed(rawPath)) {
    log("session.startpath.deny", { path: rawPath, roots: launchRoots().length });
    await say(
      launchRoots().length
        ? `⛔ "${truncate(rawPath, 120)}" is outside the allowed launch roots.`
        : "⛔ Launch-by-path is disabled. Set TG_TOPICS_LAUNCH_ROOTS on the machine to the trusted root(s) to enable it.",
    );
    return;
  }
  let isDir = false;
  try {
    isDir = existsSync(rawPath) && statSync(rawPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    await say(`⛔ Not an existing directory: ${truncate(rawPath, 120)}`);
    return;
  }
  const key = normalizePath(rawPath);
  const name = projectNameFromPath(rawPath);
  // A project already in the topic map is a RELAUNCH — resume its conversation,
  // exactly like the ▶️ button and autostart. Only a genuinely new path starts
  // fresh (nothing to resume). This is checked BEFORE resolveTopic, which would
  // otherwise create the entry and make every /start look "known".
  const resume = projectTopicId(key) !== undefined;
  let topicId: number;
  try {
    topicId = await resolveTopic(bot.api, key, name);
  } catch (e) {
    await say(`⚠️ Could not create a topic: ${truncate(String(e), 150)}`);
    return;
  }
  const live = topicSessions.get(topicId)?.size ?? 0;
  if (live > 0) {
    await say(`"${name}" already has ${live} live session(s).`);
    return;
  }
  const err = spawnSession(rawPath, name, resume);
  log("session.startpath", { path: rawPath, key, topicId, resume, error: err ?? "" });
  await say(
    err
      ? `⚠️ ${truncate(err, 180)}`
      : resume
        ? `🔄 Resuming "${name}" — it registers within ~30 s and continues the last conversation.`
        : `🚀 Launching a fresh "${name}" — it registers within ~30 s.`,
  );
}

// Resolve a /relink argument to a bridged project key: an exact normalized key,
// else a unique case-insensitive folder-name match. Returns { key } on success,
// or { candidates } listing the ambiguous/none matches for a helpful reply.
function resolveProjectArg(
  arg: string,
): { key: string } | { candidates: string[] } {
  const projects = knownProjects();
  const nk = normalizePath(arg);
  if (projects.includes(nk)) return { key: nk };
  const wanted = arg.trim().toLowerCase();
  const byName = projects.filter((p) => topicName(p).toLowerCase() === wanted);
  if (byName.length === 1) return { key: byName[0]! };
  return { candidates: byName };
}

// --- Remote session lifecycle: /stop, /new, /add, /fin ----------------------

/** The session's current display name (a /rename shows up at once). */
function sessionLabel(s: Session): string {
  const fresh = s.pid !== undefined ? sessionNameForPid(s.pid) : "";
  if (fresh) s.label = fresh;
  return s.label;
}

/** Take a session out of the registry (its console is about to go away). */
function dropSession(s: Session): void {
  const pf = pendingFin.get(s.id);
  if (pf) {
    clearTimeout(pf.timer);
    pendingFin.delete(s.id);
  }
  unbindTopic(s.id, s.topicId);
  sessions.delete(s.id);
  turns.gone(s.id);
}

/**
 * End one session's console — soft exit first (see exit.ts), the process-tree
 * kill as the fallback — and say in the topic how it went. The session leaves
 * the registry at once so nothing more is routed to it. Runs in the background:
 * the soft exit takes seconds, and when the target is the leader's own console
 * this process dies part-way (the caller has already answered).
 */
function closeSession(s: Session, cmd: string, thread: { message_thread_id?: number }): Promise<StopOutcome | "nopid"> {
  const name = sessionLabel(s);
  const pid = s.pid;
  dropSession(s);
  if (pid === undefined) return Promise.resolve("nopid");
  return stopSession(pid).then((outcome) => {
    log("session.close", { cmd, sid: s.id, pid, outcome });
    const note =
      outcome === "soft"
        ? ""
        : outcome === "forced"
          ? `⚠️ «${name}» did not quit on its own — its process was ended.`
          : `⚠️ Could not stop «${name}» — close it on the machine.`;
    if (note) void bot.api.sendMessage(GROUP_CHAT_ID, note, thread).catch(() => {});
    refreshTopicStatus(s.project);
    return outcome;
  });
}

// /fin: the session was sent "fin" and is closed when THAT turn ends. The turn
// end is the Stop hook's /mirror post. A current hook lists the Telegram
// message ids its turn consumed (inboundMids), which pins the right turn even
// when the session was busy with something else; an older hook carries no such
// list and the first turn end after the command counts (finTurnMatches).
const FIN_TIMEOUT_MS = 30 * 60_000;
const FIN_CLOSE_DELAY_MS = 2_000;
type PendingFin = { sid: string; mid: number; armedAt: number; timer: ReturnType<typeof setTimeout> };
const pendingFin = new Map<string, PendingFin>(); // sid ->

function finTurnEnded(project: string, claudeSessionId: string | undefined, inboundMids: unknown): void {
  for (const p of [...pendingFin.values()]) {
    const s = sessions.get(p.sid);
    if (!s || s.project !== project) continue;
    const live = topicSessions.get(s.topicId)?.size ?? 0;
    if (
      !finTurnMatches(
        { mid: p.mid, armedAt: p.armedAt, claudeSessionId: currentClaudeSessionId(s), soleSession: live === 1 },
        { claudeSessionId, inboundMids, now: Date.now() },
      )
    ) {
      continue;
    }
    clearTimeout(p.timer);
    pendingFin.delete(p.sid);
    log("session.fin.done", { sid: s.id, project });
    // Let the hooks of the finished turn return and its answer reach the topic.
    setTimeout(() => {
      if (!sessions.has(s.id)) return;
      const thread = { message_thread_id: s.topicId };
      const name = sessionLabel(s);
      void closeSession(s, "/fin", thread).then((outcome) => {
        if (outcome === "soft") {
          void bot.api.sendMessage(GROUP_CHAT_ID, `✅ «${name}» finished and closed.`, thread).catch(() => {});
        }
      });
    }, FIN_CLOSE_DELAY_MS);
  }
}

async function handleCommand(
  text: string,
  topicId: number | undefined,
  replyTo?: number,
  commandMid = 0,
): Promise<boolean> {
  const sp = text.search(/\s/);
  const head = (sp === -1 ? text : text.slice(0, sp)).split("@")[0]!.trim();
  const arg = sp === -1 ? "" : text.slice(sp + 1).trim();
  const thread = topicId === undefined ? {} : { message_thread_id: topicId };
  const say = (t: string): Promise<unknown> =>
    bot.api.sendMessage(GROUP_CHAT_ID, t, thread).catch(() => {});
  if (head === "/status") {
    await bot.api.sendMessage(GROUP_CHAT_ID, statusText(), thread).catch(() => {});
    return true;
  }
  if (head === "/reload-map") {
    // Re-read topics.json into the running leader (after a hand-edit), instead
    // of restarting the leader — which risks a version downgrade if an older
    // session re-elects first (live incident).
    const n = reloadMap();
    const moved = resyncSessionTopics();
    log("map.reload", { projects: n, moved });
    await say(`🔄 Reloaded the topic map — ${n} project(s)${moved ? `, moved ${moved} live session(s)` : ""}.`);
    return true;
  }
  if (head === "/relink") {
    // Link the topic this command is run in to a bridged project — recovery
    // when the mapped topic was deleted and a stray survivor holds the history.
    if (topicId === undefined) {
      await say("Run /relink inside the topic you want to link, e.g. `/relink greensms-static`.");
      return true;
    }
    if (!arg) {
      await say("Usage: `/relink <project>` — run inside the target topic. `/list` shows project names.");
      return true;
    }
    const res = resolveProjectArg(arg);
    if (!("key" in res)) {
      await say(
        res.candidates.length > 1
          ? `Ambiguous — ${res.candidates.map((k) => topicName(k)).join(", ")} all match "${truncate(arg, 40)}". Use the full path.`
          : `No bridged project matches "${truncate(arg, 60)}". \`/list\` shows the names.`,
      );
      return true;
    }
    const key = res.key;
    const old = projectTopicId(key);
    if (old === topicId) {
      await say(`"${topicName(key)}" is already linked to this topic.`);
      return true;
    }
    relinkTopic(key, topicId, topicName(key));
    const moved = resyncSessionTopics();
    log("relink", { key, from: old ?? 0, to: topicId, moved });
    await say(
      `🔗 Linked "${topicName(key)}" to this topic — messages here now reach it${moved ? ` (moved ${moved} live session(s))` : ""}. The old topic is no longer used.`,
    );
    return true;
  }
  if (head === "/list") {
    // Navigation counterpart to /status: one tappable line per project,
    // deep-linking straight into its topic — so from General (the hub) you
    // jump to a project without scrolling Telegram's topic list. Diagnostics
    // (sessions, queues, uptime) stay in /status.
    const projects = knownProjects().sort((a, b) =>
      topicName(a).localeCompare(topicName(b)),
    );
    const bridged = projects
      .map((project) => {
        const tid = projectTopicId(project);
        const glyph = statusGlyph(topicStatusOf(project));
        const name = topicName(project);
        const link = tid !== undefined ? topicLink(GROUP_CHAT_ID, tid) : null;
        return link ? `${glyph} [${name}](${link})` : `${glyph} ${name}`;
      })
      .join("\n");
    // Discovery: directories under the launch roots that are not bridged yet —
    // each with a ready /start command (a code entity: tapping it copies).
    const discovered = discoverLaunchable(new Set(projects));
    const DISCOVER_CAP = 30;
    let md = bridged || "(no bridged projects yet)";
    if (discovered.length > 0) {
      md +=
        "\n\n**Launchable (not bridged yet — tap a command to copy):**\n" +
        discovered
          .slice(0, DISCOVER_CAP)
          .map((d) => `▫️ ${d.name} — \`/start ${d.path}\``)
          .join("\n");
      if (discovered.length > DISCOVER_CAP) {
        md += `\n… and ${discovered.length - DISCOVER_CAP} more`;
      }
    }
    const formatted = mdToTelegram(md);
    for (const chunk of splitTelegram(formatted.text, formatted.entities)) {
      await bot.api
        .sendMessage(GROUP_CHAT_ID, chunk.text, {
          ...thread,
          entities: chunk.entities,
          link_preview_options: { is_disabled: true },
        })
        .catch(() => {});
    }
    return true;
  }
  if (head === "/stop" || head === "/new" || head === "/add" || head === "/fin") {
    // Remote session lifecycle, topic-scoped (General has no project):
    //   /stop  ends this topic's session(s) — as a REPLY to a console's message,
    //          only that console;
    //   /new   ends them all and launches a FRESH session (no --continue) — the
    //          from-the-phone way to clear context;
    //   /add   launches one more fresh session next to the running ones;
    //   /fin   sends "fin" to one console and closes it when that turn ends.
    // Consoles are asked to quit through their own prompt (exit.ts); the
    // process-tree kill is only the fallback.
    if (topicId === undefined) {
      await say(`Run ${head} inside a project's topic.`);
      return true;
    }
    const project = projectForTopic(topicId);
    if (!project) {
      await say("No project is bridged to this topic.");
      return true;
    }
    if (head === "/add") {
      const err = spawnSession(project, topicName(project), false); // fresh
      log("session.addcmd", { project, error: err ?? "" });
      await say(
        err
          ? `⚠️ ${truncate(err, 180)}`
          : "➕ Starting one more fresh console here — it registers within ~30 s. Reply to a console's message to address it alone.",
      );
      return true;
    }
    const live = [...(topicSessions.get(topicId) ?? [])]
      .map((sid) => sessions.get(sid))
      .filter((x): x is Session => x !== undefined);
    const target = pickCommandTarget(
      live.map((x) => x.id),
      replyTo === undefined ? undefined : { owner: ownerSession(replyTo) },
    );
    if (target.kind === "unknown") {
      await say(
        `Can't tell which console that message belongs to — reply ${head} to a message one of the consoles sent${head === "/stop" ? ", or send it without a reply to stop them all" : ""}.`,
      );
      return true;
    }
    if (head === "/fin") {
      if (target.kind === "all" && live.length !== 1) {
        await say(
          live.length === 0
            ? "No live session here — nothing to finish."
            : `${live.length} consoles are live here — reply /fin to a message of the one to finish.`,
        );
        return true;
      }
      const s = target.kind === "one" ? sessions.get(target.sid)! : live[0]!;
      const old = pendingFin.get(s.id);
      if (old) clearTimeout(old.timer);
      pendingFin.set(s.id, {
        sid: s.id,
        mid: commandMid,
        armedAt: Date.now(),
        timer: setTimeout(() => {
          pendingFin.delete(s.id);
          log("session.fin.timeout", { sid: s.id, project });
          void say(`⚠️ «${sessionLabel(s)}» has not finished \`fin\` in ${FIN_TIMEOUT_MS / 60_000} min — left open. /stop (as a reply to it) closes it.`);
        }, FIN_TIMEOUT_MS),
      });
      s.soloMids.add(commandMid);
      deliverToSession(s.id, { type: "message", from: "telegram", text: "fin", messageId: commandMid, ts: Date.now() });
      startTyping(topicId);
      beginTelegramTurn(project, s.id);
      log("session.fincmd", { project, sid: s.id, mid: commandMid });
      await say(`🏁 Sent \`fin\` to «${sessionLabel(s)}» — it will be closed when it has finished.`);
      return true;
    }
    const victims = target.kind === "one" ? [sessions.get(target.sid)!] : live;
    // Reply BEFORE stopping: if the target includes the leader's own session,
    // this process goes down with it (by design — the fleet re-elects).
    if (head === "/stop") {
      await say(
        victims.length === 0
          ? "No live session here — nothing to stop. (A queued message or ▶️ starts one.)"
          : target.kind === "one"
            ? `⏹ Closing «${sessionLabel(victims[0]!)}»…`
            : "⏹ Stopping… A new message (or ▶️) relaunches and RESUMES the conversation; use /new for a fresh one.",
      );
    } else {
      await say(
        "🆕 Starting a fresh session — previous context will NOT be carried over.",
      );
    }
    let unstoppable = 0;
    for (const s of victims) {
      if (s.pid === undefined) unstoppable++;
      void closeSession(s, head, thread);
    }
    if (target.kind === "all") clearPendingConfirm(project);
    log("session.stopcmd", { cmd: head, project, stopping: victims.length - unstoppable, unstoppable, one: target.kind === "one" });
    if (unstoppable > 0) {
      await say(
        `⚠️ ${unstoppable} session(s) did not report a pid (pre-0.17.0 or non-Windows) — close them on the machine.`,
      );
    }
    if (head === "/new") {
      const err = spawnSession(project, topicName(project), false); // fresh
      if (err) await say(`⚠️ ${truncate(err, 180)}`);
    }
    refreshTopicStatus(project);
    return true;
  }
  if (head === "/fg") {
    // Bring this topic's session console to the foreground on the machine —
    // its Windows Terminal tab (selected, window raised) or classic console
    // window. Topic-scoped like /stop.
    if (topicId === undefined) {
      await say("Run /fg inside a project's topic.");
      return true;
    }
    if (!projectForTopic(topicId)) {
      await say("No project is bridged to this topic.");
      return true;
    }
    // As a reply to a console's message: that console. Otherwise (or when the
    // message's console is not known) the most recently registered one.
    const replied = replyTo === undefined ? undefined : ownerSession(replyTo);
    const fgSids =
      replied && sessions.get(replied)?.topicId === topicId
        ? [replied]
        : [...(topicSessions.get(topicId) ?? [])];
    const pids = fgSids
      .map((sid) => sessions.get(sid)?.pid)
      .filter((p): p is number => p !== undefined);
    if (pids.length === 0) {
      await say(
        (topicSessions.get(topicId)?.size ?? 0) === 0
          ? "No live session here — nothing to bring to the front."
          : "⚠️ This session did not report a pid (pre-0.17.0 or non-Windows).",
      );
      return true;
    }
    const r = await focusConsole(pids[pids.length - 1]!);
    await say(
      r.ok
        ? r.detail.includes("on-top-unfocused")
          ? "🖥 Tab selected and the window put on top, but Windows kept keyboard focus elsewhere — click it once."
          : "🖥 Brought to the front."
        : `⚠️ Could not bring it to the front (${truncate(r.detail, 80)}).`,
    );
    return true;
  }
  if (head === "/start") {
    // `/start <path>` launches a new project; bare `/start` shows the picker of
    // projects already bridged.
    if (arg) {
      await startByPath(arg, thread);
      return true;
    }
    const kb = startKeyboard();
    await bot.api
      .sendMessage(
        GROUP_CHAT_ID,
        kb
          ? "Pick a project to launch a Claude Code session for (or send `/start <path>` for a new one):"
          : "No known projects yet — send `/start <path>` (a directory under TG_TOPICS_LAUNCH_ROOTS) to launch one.",
        { ...thread, reply_markup: kb },
      )
      .catch(() => {});
    return true;
  }
  return false;
}

function initBot(): void {
  bot = new Bot(BOT_TOKEN);
  // Flood control (429 + retry_after) and transient 5xx/network failures are
  // retried inside the API layer — see tgretry.ts.
  bot.api.config.use(apiRetry());
  botRunning = true;

  bot.on("message", async (ctx) => {
    const m = ctx.message;
    if (!inGroup(m.chat.id)) return;
    // Service messages (a pin, a forum-topic event, a member change) carry no
    // user prompt — never forward one as a turn (live: pinning in telebot woke
    // the session with "[non-text message]").
    if (isServiceMessage(m as unknown as Record<string, unknown>)) return;
    if (m.from?.is_bot) return;
    if (!isAllowedUser(m.from?.id)) return;
    const topicId = m.message_thread_id;
    // Leader-answered commands work everywhere, including the General topic.
    // `/status` and `/list` are intercepted only bare ("/status of the deploy"
    // falls through to normal delivery); `/start` is intercepted bare OR with
    // a path arg.
    const t = m.text?.trim();
    if (
      t &&
      (/^\/(status|list|stop|new|add|fin|fg|reload-map)(@\w+)?$/.test(t) ||
        /^\/(start|relink)(@\w+)?(\s+\S.*)?$/.test(t))
    ) {
      // In a forum every message "replies" to the topic's opening service
      // message — only a reply to a real message addresses a console.
      const r = m.reply_to_message;
      const replyTo =
        r && r.message_id !== topicId && !("forum_topic_created" in r) ? r.message_id : undefined;
      if (await handleCommand(t, topicId, replyTo, m.message_id)) return;
    }
    if (topicId === undefined) return; // General topic / non-topic messages ignored
    trackInbound(m.message_id, topicId);

    const from = m.from?.username ?? String(m.from?.id ?? "user");
    let text = m.text ?? m.caption ?? "";

    // A document, photo, voice note, audio file, video or video note is
    // downloaded into the inbox (bounded — see downloadFile) and reaches the
    // session as its label plus `saved:<path>`; other media keep the placeholder.
    const attachment = inboundAttachment(m);
    if (attachment) {
      const p = await downloadFile(attachment.fileId, attachment.filename, topicId);
      text = withSavedPath(attachment.text, p);
    } else if (!text) {
      // A forwarded/native rich message keeps its content in rich_message.blocks,
      // not m.text (Bot API 10.2). Flatten it so the session gets the words
      // instead of a blank — otherwise it may go hunting for a file that is not
      // there (the cross-topic read incident).
      const rich = richMessageToText(
        (m as unknown as { rich_message?: unknown }).rich_message,
      );
      if (rich) {
        text = rich;
      } else {
        text = "[non-text message]";
        // Still nothing readable: log the top-level field KEYS only (never
        // values) so an unforeseen text-less message reveals where its content
        // lives, with nothing leaked.
        log("inbound.notext", {
          mid: m.message_id,
          keys: Object.keys(m as unknown as Record<string, unknown>).slice(0, 40),
        });
      }
    }

    const inbound: Inbound = {
      type: "message",
      from,
      text,
      messageId: m.message_id,
      ts: Date.now(),
    };
    // A reply to a specific session's message routes only to that session; a
    // fresh (non-reply) message still fans to every session on the topic.
    const owner = m.reply_to_message
      ? ownerSession(m.reply_to_message.message_id)
      : undefined;
    log("inbound.message", {
      mid: m.message_id,
      topic: topicId,
      owner: owner ?? "fan",
      // Which message was replied to and who was recorded as its owner — so a
      // fanned-out reply can be explained from the log alone.
      replyTo: m.reply_to_message?.message_id,
      replyOwner: m.reply_to_message
        ? sessionForSentMessage(m.reply_to_message.message_id) ?? "untracked"
        : undefined,
    });
    if (owner) deliverToSession(owner, inbound);
    else deliver(topicId, inbound);
    // Acknowledge routed delivery; the no-session case posts its own notice.
    if (owner || (topicSessions.get(topicId)?.size ?? 0) > 0) {
      startTyping(topicId);
      // A Telegram-driven turn is now working — set it here rather than relying
      // on the activity hook, which may not fire for channel-injected prompts
      // (the Stop hook still returns it to ready). No-op if the topic is unmapped.
      const proj = projectForTopic(topicId);
      if (proj) {
        // A reply goes to one console and starts only its turn; a fanned-out
        // message starts a turn on every console of the topic.
        beginTelegramTurn(proj, owner);
        checkHookless(proj, topicId); // warn if this session has no auto-mirror
      }
    }
  });

  bot.on("callback_query", async (ctx) => {
    const cb = ctx.callbackQuery;
    const msg = cb.message;
    const parsed = parseCallback(cb.data ?? "");

    // Permission-relay buttons are handled entirely here — never delivered as a
    // normal button choice.
    if (parsed.kind === "permission") {
      await handlePermissionCallback(
        ctx,
        parsed.behavior,
        parsed.sessionId,
        parsed.requestId,
      );
      return;
    }

    // "Start a session" buttons (the /start picker and no-session notices) are
    // leader-handled: there may be no session to deliver to by definition.
    if (parsed.kind === "start") {
      if (!msg || !inGroup(msg.chat.id) || !isAllowedUser(cb.from?.id)) {
        await ctx.answerCallbackQuery({ text: "Not authorized." }).catch(() => {});
        return;
      }
      const project = projectForTopic(parsed.topicId);
      if (!project) {
        await ctx.answerCallbackQuery({ text: "Unknown project." }).catch(() => {});
        return;
      }
      const live = topicSessions.get(parsed.topicId)?.size ?? 0;
      if (live > 0) {
        await ctx
          .answerCallbackQuery({ text: `Already running (${live} session(s) live).` })
          .catch(() => {});
        return;
      }
      // A known project (already bridged) — resume its most recent conversation.
      const err = spawnSession(project, topicName(project), true);
      log("session.start.tap", { project, error: err ?? "" });
      await ctx
        .answerCallbackQuery({
          text: err ? `⚠️ ${truncate(err, 180)}` : "🚀 Launching — it registers within ~30 s.",
        })
        .catch(() => {});
      return;
    }

    if (!msg || !inGroup(msg.chat.id)) {
      await ctx.answerCallbackQuery().catch(() => {});
      log("callback.drop", { reason: "chat" });
      return;
    }
    if (!isAllowedUser(cb.from?.id)) {
      await ctx.answerCallbackQuery().catch(() => {});
      log("callback.drop", { reason: "user", from: String(cb.from?.id ?? "") });
      return;
    }
    if (msg.message_thread_id === undefined) {
      await ctx.answerCallbackQuery().catch(() => {});
      log("callback.drop", { reason: "no-thread", mid: msg.message_id });
      return;
    }
    // A choice button's callback_data is the option index; map it back to the
    // label we sent so the session sees the human-readable choice.
    let data: string;
    if (parsed.kind === "choice") {
      // takeOptions consumes the labels, so the keyboard stays consumed even
      // across a later leader hand-off.
      const opts = takeOptions(msg.message_id);
      data = opts?.[parsed.index] ?? String(parsed.index);
      // A tap must be visibly acknowledged: toast the choice, stamp it into the
      // message, and drop the keyboard so the buttons read as consumed. Passing
      // the original entities keeps the message's formatting intact.
      await ctx
        .answerCallbackQuery({ text: truncate(`✅ ${data}`, 200) })
        .catch(() => {});
      if ("text" in msg && msg.text) {
        await ctx
          .editMessageText(`${msg.text}\n\n➡️ ${data}`, { entities: msg.entities })
          .catch(() => ctx.editMessageReplyMarkup(undefined).catch(() => {}));
      } else {
        await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      }
    } else {
      data = parsed.data;
      await ctx.answerCallbackQuery().catch(() => {});
    }
    const inbound: Inbound = {
      type: "callback",
      from: cb.from?.username ?? String(cb.from?.id ?? "user"),
      data,
      messageId: msg.message_id,
      ts: Date.now(),
    };
    // Route the tap to the session that posted the buttons; else fan to topic.
    const owner = ownerSession(msg.message_id);
    log("inbound.callback", { mid: msg.message_id, data, owner: owner ?? "fan" });
    if (owner) deliverToSession(owner, inbound);
    else deliver(msg.message_thread_id, inbound);
    // The tap starts a turn that owes the topic an answer, like a message does.
    if (owner || (topicSessions.get(msg.message_thread_id)?.size ?? 0) > 0) {
      const proj = projectForTopic(msg.message_thread_id);
      if (proj) mirrorWatch.expect(proj);
    }
  });

  bot.on("message_reaction", (ctx) => {
    const r = ctx.messageReaction;
    if (!inGroup(r.chat.id)) return;
    if (!isAllowedUser(r.user?.id)) return;
    const topicId = topicForSentMessage(r.message_id);
    if (topicId === undefined) return;
    const emoji = r.new_reaction.find((x) => x.type === "emoji")?.emoji ?? "";
    if (!emoji) return;
    const inbound: Inbound = {
      type: "reaction",
      from: r.user?.username ?? String(r.user?.id ?? "user"),
      emoji,
      messageId: r.message_id,
      ts: Date.now(),
    };
    // Route to the session that sent the reacted message; else fan to topic.
    const owner = ownerSession(r.message_id);
    log("inbound.reaction", { mid: r.message_id, owner: owner ?? "fan" });
    if (owner) deliverToSession(owner, inbound);
    else deliver(topicId, inbound);
  });
}

// The Claude conversation id session `s` is on now. A console reports its id
// once, at registration; `/resume` or `/clear` then moves it to another
// conversation and the registered id no longer matches what its Stop hook
// sends — on a topic with 2+ consoles its answers were tracked to nobody and
// every reply to them fanned out. The session record is the source of truth,
// so re-read it (and keep the registered id when the record is unreadable).
function currentClaudeSessionId(s: Session): string | undefined {
  if (s.pid === undefined) return s.claudeSessionId;
  const now = currentConversationId(s.claudeSessionId, claudeSessionIdForPid(s.pid));
  if (now !== s.claudeSessionId) {
    log("session.conversation.changed", { sid: s.id, project: s.project });
    s.claudeSessionId = now;
  }
  return s.claudeSessionId;
}

// Bot-sent message bookkeeping (topic for reaction routing, owning session for
// reply/tap routing, button labels) lives in sent.ts — one record per message,
// persisted so it survives leader hand-offs.

// The live session that owns a message, if it still exists. After a hand-off
// the persisted owner id is stale until that client re-registers (with prev,
// which remaps ownership). A RESTARTED console never sends prev (new process,
// fresh sid) — there the Claude conversation id stored with the message finds
// it again (pickReplyOwner). No live match degrades to topic fan-out instead
// of routing into a dead queue.
function ownerSession(messageId: number): string | undefined {
  for (const x of sessions.values()) currentClaudeSessionId(x);
  return pickReplyOwner(
    {
      sessionId: sessionForSentMessage(messageId),
      claudeSessionId: claudeSessionForSentMessage(messageId),
    },
    [...sessions.values()].map((x) => ({
      sid: x.id,
      topicId: x.topicId,
      claudeSessionId: x.claudeSessionId,
    })),
    topicForSentMessage(messageId),
  );
}

// --- Permission relay (opt-in `claude/channel/permission`) ---
//
// Claude Code sends notifications/claude/channel/permission_request to the
// requesting session's MCP server when a tool call needs approval; that server
// calls /permissionAsk here. We post Allow/Deny buttons into the session's
// topic and, on tap, hand the decision back to that same session — which emits
// notifications/claude/channel/permission to Claude Code. Keyed by
// sessionId:requestId so a request id can't collide across concurrent projects.
type PendingPermission = {
  sessionId: string;
  requestId: string;
  messageId: number; // the Telegram message carrying the buttons
  toolName: string;
  description: string;
  inputPreview: string;
  createdAt: number;
};
const pendingPermissions = new Map<string, PendingPermission>();
const permKey = (sessionId: string, requestId: string): string =>
  `${sessionId}:${requestId}`;

// The posted buttons embed the ASK-TIME session id; if the session
// re-registered meanwhile (any poll hiccup), the exact key misses. Fall back
// to the tapped message's id — unique per prompt — NOT a bare requestId scan,
// which could match a same-id request in a different project's topic and
// approve the wrong tool call.
function findPendingPermission(
  sessionId: string,
  requestId: string,
  messageId: number,
): { key: string; pending: PendingPermission } | undefined {
  const exact = permKey(sessionId, requestId);
  const hit = pendingPermissions.get(exact);
  if (hit) return { key: exact, pending: hit };
  for (const [key, pending] of pendingPermissions) {
    if (pending.messageId === messageId) return { key, pending };
  }
  return undefined;
}

async function handlePermissionCallback(
  ctx: Context,
  behavior: "allow" | "deny" | "more",
  sessionId: string,
  requestId: string,
): Promise<void> {
  const msg = ctx.callbackQuery?.message;
  if (!msg || !inGroup(msg.chat.id) || !isAllowedUser(ctx.from?.id)) {
    await ctx.answerCallbackQuery({ text: "Not authorized." }).catch(() => {});
    return;
  }
  const found = findPendingPermission(sessionId, requestId, msg.message_id);
  if (!found) {
    await ctx
      .answerCallbackQuery({ text: "Request no longer available." })
      .catch(() => {});
    return;
  }
  const { key, pending } = found;
  // Route by the entry's CURRENT owner (prev-migration keeps it live), not the
  // stale sid baked into the tapped button.
  const owner = pending.sessionId;

  if (behavior === "more") {
    let prettyInput: string;
    try {
      prettyInput = JSON.stringify(JSON.parse(pending.inputPreview), null, 2);
    } catch {
      prettyInput = pending.inputPreview;
    }
    const expanded =
      `🔐 Permission: ${pending.toolName}\n\n` +
      `tool: ${pending.toolName}\n` +
      `description: ${pending.description}\n` +
      `input:\n${prettyInput}`;
    await ctx
      .editMessageText(truncate(expanded, 3500), {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Allow", callback_data: permCallbackData("allow", owner, pending.requestId) },
              { text: "❌ Deny", callback_data: permCallbackData("deny", owner, pending.requestId) },
            ],
          ],
        },
      })
      .catch(() => {});
    await ctx.answerCallbackQuery().catch(() => {});
    return;
  }

  // allow / deny → delete first so a double-tap can't fire twice, then hand the
  // decision to the owning session — its CURRENT id (prev-migration keeps the
  // pending entry pointed at the live session), not the ask-time id baked into
  // the button.
  pendingPermissions.delete(key);
  // The prompt is answered — drop 🔔 (back to ⏳/🟢 per the session's activity).
  const ownerProj = sessions.get(owner)?.project;
  if (ownerProj) refreshTopicStatus(ownerProj);
  if (!sessions.has(owner)) {
    // Never confirm a decision that went nowhere: the old code answered
    // "✅ Allowed" while deliverToSession dropped it and the terminal prompt
    // sat unanswered — a silent false success.
    log("permission.orphan", { sid: owner, behavior, requestId: pending.requestId });
    await ctx
      .answerCallbackQuery({ text: "⚠️ Session is gone — answer the prompt in the terminal." })
      .catch(() => {});
    if ("text" in msg && msg.text) {
      await ctx
        .editMessageText(`${msg.text}\n\n⚠️ Session gone — not delivered`)
        .catch(() => {});
    }
    return;
  }
  log("permission.decision", { sid: owner, behavior, requestId: pending.requestId });
  deliverToSession(owner, {
    type: "permission",
    requestId: pending.requestId,
    behavior,
    messageId: msg.message_id,
    ts: Date.now(),
  });
  const label = behavior === "allow" ? "✅ Allowed" : "❌ Denied";
  await ctx.answerCallbackQuery({ text: label }).catch(() => {});
  if ("text" in msg && msg.text) {
    await ctx.editMessageText(`${msg.text}\n\n${label}`).catch(() => {});
  }
}

// --- Sending with topic-recovery ---

function isThreadGone(e: unknown): boolean {
  return (
    e instanceof GrammyError &&
    e.error_code === 400 &&
    /thread not found/i.test(e.description)
  );
}

async function withRecovery<T>(
  s: Session,
  send: (topicId: number) => Promise<T>,
): Promise<T> {
  try {
    return await send(s.topicId);
  } catch (e) {
    if (!isThreadGone(e)) throw e;
    const old = s.topicId;
    const fresh = await recreateTopic(bot.api, s.project);
    if (fresh !== old) {
      // The mapped topic was deleted on Telegram's side; a new one was created
      // and the map repointed. Say so in the NEW topic, or the move looks like
      // a mysterious duplicate — the old topic (with its history) is stranded
      // where it was, and messages now land here. Once per recreate.
      log("topic.recreate.notice", { project: s.project, old, fresh });
      void bot.api
        .sendMessage(
          GROUP_CHAT_ID,
          "ℹ️ The previous topic for this project was deleted, so this fresh one replaces it — messages now go here. (Any history in the old topic stays where it was.)",
          { message_thread_id: fresh },
        )
        .catch(() => {});
    }
    // Migrate every session bound to the dead topic onto the fresh one.
    const set = topicSessions.get(old);
    if (set) {
      for (const sid of set) {
        const other = sessions.get(sid);
        if (other) other.topicId = fresh;
        bindTopic(sid, fresh);
      }
      topicSessions.delete(old);
    } else {
      // This session may have already been migrated by a concurrent recovery;
      // make sure it points at (and is bound to) the fresh topic regardless.
      s.topicId = fresh;
      bindTopic(s.id, fresh);
    }
    return await send(fresh);
  }
}

// A session that sent its own outbound this turn (a send_message with buttons, a
// file, an edit) has "spoken" — the Stop auto-mirror then skips, so an
// interactive turn is not double-posted. Reset at each turn start: the
// UserPromptSubmit "start" ping for a console turn, inbound routing for a
// Telegram turn. Kept per console (see turnledger.ts): one console's message
// must not stand down the mirror of another console on the same topic. The
// ledger also remembers the last text each console mirrored, so a re-fired
// Stop (stop_hook_active) does not double-post identical text.
const turns = createTurnLedger();

// Above this many chunks the mirror stops push-flooding the topic: it sends one
// preview message and attaches the full answer as a .md file (one notification).
const MIRROR_MAX_CHUNKS = 4;
// A turn is starting for `project`: whatever the session said LAST turn no
// longer stands the auto-mirror down, a fresh answer may legitimately repeat
// the previous one, and the badge shows ⏳. Every turn-starting path goes
// through here — the live inbound route, the held-inbox drain at register and
// the start hook — so the mirror never hinges on the activity hook alone.
// `sid` names the console whose turn it is. It narrows the reset only on a
// topic with several consoles; a lone console's turn is the project's, as it
// always was, and so is a turn nobody can attribute (a start hook older than
// 0.23.4 names no console).
function beginTurn(project: string, sid?: string): void {
  const topicId = projectTopicId(project);
  const consoles = topicId === undefined ? 0 : (topicSessions.get(topicId)?.size ?? 0);
  turns.turnStarted(project, consoles > 1 ? sid : undefined);
  setActivity(project, "working");
}
// Cooldown for the "mirror incomplete" notice, so a persistent outage does not
// itself flood the topic.
const lastMirrorNotice = new Map<number, number>();

// A Telegram-driven turn ended (`idle`) and no answer followed — neither a
// mirror post nor a message the session sent itself (see mirrorwatch.ts). The
// grace period outlasts the mirror hook's retries: three 6 s attempts, ~19 s.
const MIRROR_MISSING_GRACE_MS = 30_000;
const mirrorWatch = createMirrorWatch({
  graceMs: MIRROR_MISSING_GRACE_MS,
  onMissing: (project) => notifyMirrorMissing(project),
});

function notifyMirrorMissing(project: string): void {
  const topicId = projectTopicId(project);
  if (topicId === undefined) return;
  // With several consoles on the topic the `idle` of one says nothing about the
  // others — the answer may still be coming from another console. Log only.
  const live = topicSessions.get(topicId)?.size ?? 0;
  const now = Date.now();
  const notified =
    live <= 1 && now - (lastMirrorNotice.get(topicId) ?? 0) >= FAILURE_NOTICE_COOLDOWN_MS;
  log("mirror.missing", { project, sessions: live, notified });
  if (!notified) return;
  lastMirrorNotice.set(topicId, now);
  void bot.api
    .sendMessage(
      GROUP_CHAT_ID,
      "⚠️ The turn ended, but its answer did not reach this topic — read it in the console.",
      { message_thread_id: topicId },
    )
    .catch(() => {});
}

// A turn started from Telegram (a message, a drained held message, /fin): the
// topic is owed its answer. `sid` — the one console it was delivered to.
function beginTelegramTurn(project: string, sid?: string): void {
  beginTurn(project, sid);
  mirrorWatch.expect(project);
}

// The session sent something to the topic itself this turn: ITS auto-mirror
// stands down, and the topic has its answer.
function markSpoke(s: Session): void {
  turns.spoke(s.project, s.id);
  mirrorWatch.answered(s.project);
}

// Projects whose session has ever reported an activity ping or a mirror POST —
// i.e. its plugin is new enough to carry the working/idle + auto-mirror hooks.
// A long-running session started before those hooks existed never appears here,
// so with manual duplication turned off its answers would silently never reach
// the topic. We detect that and warn (once, per topic) instead of losing them.
const hookedProjects = new Set<string>();
const HOOKLESS_GRACE_MS = 60_000; // a real hook fires well within this
const HOOKLESS_WARN_COOLDOWN_MS = 60 * 60_000;
const hooklessTimers = new Map<string, ReturnType<typeof setTimeout>>();
const hooklessWarned = new Map<number, number>();

// Any hook POST (activity or mirror) proves the session carries the hooks.
function markHooked(project: string): void {
  hookedProjects.add(project);
  const t = hooklessTimers.get(project);
  if (t) {
    clearTimeout(t);
    hooklessTimers.delete(project);
  }
}

// A Telegram turn was routed to a live session on this project. If no hook POST
// arrives within a grace window, its plugin predates auto-mirror — the answer
// will never appear in the topic, so warn the user to restart the session.
// (Only Telegram-driven turns are observable to the leader; a console-driven
// hookless turn is invisible here — restarting the session is the real fix.)
function checkHookless(project: string, topicId: number): void {
  if (hookedProjects.has(project) || hooklessTimers.has(project)) return;
  const timer = setTimeout(() => {
    hooklessTimers.delete(project);
    if (hookedProjects.has(project)) return;
    const now = Date.now();
    if (now - (hooklessWarned.get(topicId) ?? 0) < HOOKLESS_WARN_COOLDOWN_MS) return;
    hooklessWarned.set(topicId, now);
    void bot.api
      .sendMessage(
        GROUP_CHAT_ID,
        "⚠️ This session is running a plugin version without auto-mirror — Claude's answers are NOT mirrored to this topic. Restart the project in a new session to enable auto-mirror.",
        { message_thread_id: topicId },
      )
      .catch(() => {});
  }, HOOKLESS_GRACE_MS);
  timer.unref?.();
  hooklessTimers.set(project, timer);
}

// Recreate a deleted/closed topic for a project (the mirror path has no Session
// to hand to withRecovery), migrating every session bound to the dead topic.
async function recoverMirrorTopic(project: string, old: number): Promise<number> {
  const fresh = await recreateTopic(bot.api, project);
  const set = topicSessions.get(old);
  if (set) {
    for (const sid of set) {
      const other = sessions.get(sid);
      if (other) other.topicId = fresh;
      bindTopic(sid, fresh);
    }
    topicSessions.delete(old);
  }
  return fresh;
}

function notifyMirrorGap(topicId: number, sent: number, total: number): void {
  const now = Date.now();
  if (now - (lastMirrorNotice.get(topicId) ?? 0) < FAILURE_NOTICE_COOLDOWN_MS) return;
  lastMirrorNotice.set(topicId, now);
  void bot.api
    .sendMessage(
      GROUP_CHAT_ID,
      `⚠️ Answer only partially mirrored (${sent}/${total} parts) — the full text is in the console.`,
      { message_thread_id: topicId },
    )
    .catch(() => {});
}

// Auto-mirror: post a session's final answer to its topic verbatim — the Stop
// hook (mirror.ts) extracts the turn's last assistant message and sends it
// here. No session-label prefix: this is the console text 1:1. Because manual
// duplication is OFF, this is the ONLY phone copy, so a failure must be VISIBLE
// (a cooldown-guarded ⚠️ notice), the tail must not be dropped on a mid-stream
// error, and a deleted topic is recovered like sendText's withRecovery.
// Which registered session a mirrored answer belongs to, so a reply to it
// routes back there instead of fanning out to every console on the project
// (live incident: two consoles resuming one conversation both answered every
// reply — the mirror path was project-keyed and never attributed). Matched by
// the Claude conversation id the Stop hook forwarded; a lone session on the
// topic owns its mirror unambiguously; two-plus unmatched sessions stay
// untracked (the reply fans out, exactly the pre-0.20.3 behaviour).
function mirrorOwnerSid(topicId: number, claudeSessionId?: string): string | undefined {
  return pickMirrorOwner(topicMembers(topicId), claudeSessionId);
}

function topicMembers(topicId: number): { sid: string; claudeSessionId?: string }[] {
  return [...(topicSessions.get(topicId) ?? [])].map((sid) => {
    const s = sessions.get(sid);
    return { sid, claudeSessionId: s ? currentClaudeSessionId(s) : undefined };
  });
}

// The registered console a hook's signal came from (pickSpeaker), for the
// per-console turn state; undefined when it cannot be told.
function speakerSid(project: string, claudeSessionId?: string): string | undefined {
  const topicId = projectTopicId(project);
  if (topicId === undefined) return undefined;
  return pickSpeaker(topicMembers(topicId), claudeSessionId);
}


// Who answered, when a topic is served by 2+ consoles: «name» (the Claude Code
// session name — /rename, else derived — re-read from the session record so a
// rename shows up at once). Members in registration order, so a " #k"
// tiebreak for twin names stays stable.
function headerFor(topicId: number, ownerSid: string | undefined): string {
  const members = [...(topicSessions.get(topicId) ?? [])]
    .map((sid) => sessions.get(sid))
    .filter((x): x is Session => x !== undefined)
    .sort((a, b) => a.bornAt - b.bornAt)
    .map((x) => {
      const fresh = x.pid !== undefined ? sessionNameForPid(x.pid) : "";
      if (fresh) x.label = fresh;
      return { sid: x.id, label: x.label };
    });
  return sessionHeader(members, ownerSid);
}

async function mirrorToTopic(
  project: string,
  text: string,
  claudeSessionId?: string,
  speaker?: string,
): Promise<void> {
  let topicId = projectTopicId(project);
  if (topicId === undefined) return;
  // Idempotent against a re-fired Stop delivering byte-identical text. Keyed
  // by the console the mirror came from, else by its conversation id, so the
  // check still tells consoles nobody could attribute apart.
  const who = speaker ?? `conv:${claudeSessionId ?? ""}`;
  if (!turns.mirrored(project, who, text)) return;
  stopTyping(topicId); // the reply is arriving — drop the "typing" keepalive

  // The session this answer came from — its mirrored message(s) are tracked to
  // it so a reply routes back (ownerSession), not fanned out.
  const ownerSid = mirrorOwnerSid(topicId, claudeSessionId);
  // Its conversation id is taken NOW: by the time Telegram confirms the
  // message the owner may have re-registered, and its old record is gone —
  // the message was then tracked with no conversation id at all, and a reply
  // to it fanned out. The hook's own id is the sender's by definition.
  const ownerConversation =
    claudeSessionId || (ownerSid ? sessions.get(ownerSid)?.claudeSessionId : undefined);
  const track = (messageId: number): void => {
    if (ownerSid && topicId !== undefined) {
      trackSent(messageId, {
        topicId,
        sessionId: ownerSid,
        claudeSessionId: ownerConversation,
      });
    }
  };

  // Name the console when the topic has several (the only deviation from the
  // console text: a header line). Dedup above keys on the raw text.
  const header = headerFor(topicId, ownerSid);
  if (header) text = `**${header}**

${text}`;

  // Native tables when the answer contains one (normalized so Telegram parses
  // them). A rich failure falls through to the classic chunked pipeline below.
  const richId = await tryRichTable(topicId, text);
  if (richId !== undefined) {
    track(richId);
    return;
  }

  const formatted = mdToTelegram(text);
  const chunks = splitTelegram(formatted.text, formatted.entities).filter((c) => c.text.trim());
  if (chunks.length === 0) return;

  const io: MirrorIO = {
    send: async (t, entities, notify) => {
      const sent = await bot.api.sendMessage(GROUP_CHAT_ID, t, {
        message_thread_id: topicId,
        entities,
        disable_notification: !notify,
      });
      track(sent.message_id);
    },
    attach: (full, n) =>
      bot.api
        .sendDocument(GROUP_CHAT_ID, new InputFile(new TextEncoder().encode(full), "answer.md"), {
          message_thread_id: topicId,
          caption: `… full answer attached (${n} parts)`,
          disable_notification: true,
        })
        .then(() => {}),
    recover: async () => {
      topicId = await recoverMirrorTopic(project, topicId!);
    },
    classify: (e) =>
      isThreadGone(e)
        ? "thread-gone"
        : e instanceof GrammyError && e.error_code === 400
          ? "retry-plain"
          : "fatal",
    onFail: (e) => log("mirror.fail", { project, error: String(e) }),
    notifyGap: (sent, total) => {
      if (topicId !== undefined) notifyMirrorGap(topicId, sent, total);
    },
  };
  await mirrorChunks(chunks, text, MIRROR_MAX_CHUNKS, io);
}

// A message containing a GFM table is sent as ONE Telegram rich message (Bot
// API 10.2): Telegram parses GFM server-side and renders real tables on every
// client — proven to render every shape correctly (multiple tables, wide,
// bold cells, numbered headings, trailing lists) ONCE the markdown is
// well-formed. The earlier "crooked tables" were never Telegram's fault: the
// model routinely writes a table glued to the line above with no blank line,
// which GFM (correctly) reads as paragraph text — so we normalizeTablesForRich
// to insert the required blank line around every table before sending
// (reproduced live: K crooked, K+blank-line M perfect). Any rich failure
// (parse reject, caps, thread gone) falls back to the classic entity pipeline.
//
// Unlike a plain message (4096 cap), a rich message holds far more — Telegram
// accepted 48 KB in a live probe. Gating the rich path at 4096 wrongly forced a
// long report with a table down the classic pipeline, where a wide table became
// stacked cards (live: greensms_sip, a 4145-char answer). The cap is now high
// enough for any real report; a genuinely oversized one still rich-fails and
// falls back to the split classic pipeline.
const RICH_MESSAGE_MAX = 40_000;
async function tryRichTable(
  topicId: number,
  md: string,
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] },
): Promise<number | undefined> {
  if (md.length > RICH_MESSAGE_MAX || !hasGfmTable(md)) return undefined;
  try {
    const sent = await bot.api.sendRichMessage(
      GROUP_CHAT_ID,
      { markdown: normalizeTablesForRich(md) },
      { message_thread_id: topicId, ...(reply_markup ? { reply_markup } : {}) },
    );
    log("rich.sent", { topic: topicId, chars: md.length });
    return sent.message_id;
  } catch (e) {
    log("rich.fallback", { topic: topicId, error: String(e).slice(0, 200) });
    return undefined;
  }
}

function withHeader(header: string, body: string): string {
  return header ? (body ? `${header} ${body}` : header) : body;
}

async function sendText(s: Session, text: string, options?: string[]): Promise<number> {
  stopTyping(s.topicId); // the reply is arriving — drop the "typing" keepalive
  const outText =
    withHeader(headerFor(s.topicId, s.id), text);
  const richMarkup = options?.length
    ? { inline_keyboard: options.map((o, j) => [{ text: o, callback_data: String(j) }]) }
    : undefined;
  const richId = await tryRichTable(s.topicId, outText, richMarkup);
  if (richId !== undefined) {
    trackSent(richId, {
      topicId: s.topicId,
      sessionId: s.id,
      claudeSessionId: s.claudeSessionId,
      options: options?.length ? options : undefined,
    });
    return richId;
  }
  // Markdown is converted to explicit entities (never parse_mode): intra-word
  // underscores stay literal (`aaa_bbb_ccc` no longer renders "aaabbbccc" with
  // an italic middle) and malformed markup degrades to plain text instead of a
  // Telegram 400. Oversized messages are split at line boundaries — Telegram
  // rejects >4096 outright.
  const formatted = mdToTelegram(outText);
  const chunks = splitTelegram(formatted.text, formatted.entities);
  const ids: number[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const last = i === chunks.length - 1;
    const reply_markup =
      last && options?.length
        ? { inline_keyboard: options.map((o, j) => [{ text: o, callback_data: String(j) }]) }
        : undefined;
    const msgId = await withRecovery(s, async (topicId) => {
      try {
        const sent = await bot.api.sendMessage(GROUP_CHAT_ID, chunk.text, {
          message_thread_id: topicId,
          entities: chunk.entities,
          reply_markup,
        });
        return sent.message_id;
      } catch (e) {
        // Entities Telegram rejects (defensive) — deliver unformatted.
        if (e instanceof GrammyError && e.error_code === 400 && chunk.entities) {
          const sent = await bot.api.sendMessage(GROUP_CHAT_ID, chunk.text, {
            message_thread_id: topicId,
            reply_markup,
          });
          return sent.message_id;
        }
        throw e;
      }
    });
    trackSent(msgId, {
      topicId: s.topicId,
      sessionId: s.id,
      claudeSessionId: s.claudeSessionId,
      options: last && options?.length ? options : undefined,
    });
    ids.push(msgId);
  }
  return ids[ids.length - 1]!;
}

const PHOTO_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"]);

async function sendFile(s: Session, path: string, caption: string): Promise<number> {
  stopTyping(s.topicId);
  const isPhoto = PHOTO_EXT.has(path.slice(path.lastIndexOf(".")).toLowerCase());
  const cap =
    withHeader(headerFor(s.topicId, s.id), caption);
  const msgId = await withRecovery(s, async (topicId) => {
    const opts = { message_thread_id: topicId, caption: cap || undefined };
    const sent = isPhoto
      ? await bot.api.sendPhoto(GROUP_CHAT_ID, new InputFile(path), opts)
      : await bot.api.sendDocument(GROUP_CHAT_ID, new InputFile(path), opts);
    return sent.message_id;
  });
  trackSent(msgId, {
    topicId: s.topicId,
    sessionId: s.id,
    claudeSessionId: s.claudeSessionId,
  });
  return msgId;
}

// --- Control API (loopback only) ---

function json(data: unknown, status = 200): Response {
  // Closes the connection per response — see CONTROL_RESPONSE_HEADERS for why
  // a pooled keep-alive socket must never survive a served request here.
  return new Response(JSON.stringify(data), {
    status,
    headers: CONTROL_RESPONSE_HEADERS,
  });
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/health") {
    return json({ ok: true, sessions: sessions.size, version: VERSION, pid: process.pid });
  }

  // Activity ping from the session's UserPromptSubmit/PreToolUse/Stop hooks —
  // the ONLY way the leader learns a console-driven turn is working vs idle
  // (the channel protocol carries no such signal). Keyed by project string with
  // no sessionId, so it MUST sit above the sid guard, alongside /health and
  // /register. Loopback-only and unauthenticated, exactly like the rest.
  if (path === "/activity" && req.method === "POST") {
    const { project, state, claudeSessionId } = (await req.json().catch(() => ({}))) as {
      project?: string;
      state?: string;
      claudeSessionId?: unknown;
    };
    log("activity", { project: project ?? "", state: state ?? "" });
    if (project) {
      markHooked(project); // this session carries the hooks
      // App-level proof the session surfaces messages — confirm the delivery.
      lastActivityAt.set(project, Date.now());
      clearPendingConfirm(project);
      if (state === "failed") notifyTurnFailed(project);
      else if (state === "start") {
        // Turn boundary (UserPromptSubmit). The start hook names its console
        // from 0.23.4 on; an older one starts the turn for the whole project.
        const conversation =
          typeof claudeSessionId === "string" && claudeSessionId.trim()
            ? claudeSessionId.trim()
            : undefined;
        beginTurn(project, conversation ? speakerSid(project, conversation) : undefined);
      }
      else {
        setActivity(project, state === "idle" ? "idle" : "working");
        if (state === "idle") mirrorWatch.turnEnded(project); // its /mirror is due
      }
    }
    return json({ ok: true });
  }

  // Auto-mirror the turn's final answer, sent by the Stop hook (mirror.ts) with
  // the turn's last assistant message. Skipped when the session already
  // spoke this turn (buttons/file/edit) so interactive turns aren't doubled.
  // Keyed by project, no sessionId — sits above the sid guard like /activity.
  if (path === "/mirror" && req.method === "POST") {
    const { project, text, claudeSessionId, inboundMids } = (await req.json().catch(() => ({}))) as {
      project?: string;
      text?: string;
      claudeSessionId?: string;
      inboundMids?: unknown;
    };
    if (project) {
      markHooked(project); // a mirror POST proves the hook is present
      mirrorWatch.answered(project); // the turn's answer arrived (or it had none to give)
      lastActivityAt.set(project, Date.now());
      clearPendingConfirm(project); // a completed turn certainly consumed inbound
    }
    // Stands down only when the console this mirror came from spoke itself.
    // A mirror nobody can attribute is posted: a possible repeat beats a lost
    // answer.
    const speaker = project ? speakerSid(project, claudeSessionId) : undefined;
    const skipped =
      !project ||
      !text ||
      !text.trim() ||
      (speaker !== undefined && turns.hasSpoken(project, speaker));
    log("mirror", {
      project: project ?? "",
      chars: (text ?? "").length,
      skipped,
      sid: speaker ?? "",
    });
    if (!skipped) void mirrorToTopic(project!, text!, claudeSessionId, speaker);
    if (project) finTurnEnded(project, claudeSessionId, inboundMids);
    return json({ ok: true });
  }

  if (path === "/register" && req.method === "POST") {
    const { project, name, label, prev, version, pid, claudeSessionId } =
      (await req.json()) as {
        project: string;
        name: string;
        label?: string;
        prev?: string;
        version?: string;
        pid?: number;
        claudeSessionId?: string;
      };
    // Version handshake: a session running newer code must lead, or every
    // plugin update silently keeps the old leader's bugs alive until the user
    // hunts down and kills the process. Step down and tell the caller to take
    // over — checked before any registration so no state is built on a leader
    // that is about to die.
    if (isNewerVersion(String(version ?? ""), VERSION)) {
      scheduleStepDown(String(version));
      return json({ handoff: true, version: VERSION });
    }
    let topicId: number;
    try {
      topicId = await resolveTopic(bot.api, project, name);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
    const id = randomUUID().slice(0, 8);
    const fresh: Session = {
      id,
      project,
      topicId,
      // A branch name (from the follower) or a short id slice — used only to tag
      // outbound messages when the topic has more than one session.
      label: (label ?? "").trim() || id.slice(0, 4),
      queue: [],
      soloMids: new Set<number>(),
      waiter: null,
      waiterTimer: null,
      lastActive: Date.now(),
      bornAt: Date.now(),
      pid: typeof pid === "number" && Number.isFinite(pid) && pid > 1 ? pid : undefined,
      claudeSessionId:
        typeof claudeSessionId === "string" && claudeSessionId.trim()
          ? claudeSessionId.trim()
          : undefined,
    };
    sessions.set(id, fresh);
    bindTopic(id, topicId);
    // The same client re-registering (it saw its previous poll fail): move the
    // old session's undrained queue and message ownership onto the new id, so
    // replies and button taps on already-sent messages keep routing here
    // instead of rotting in a queue nobody polls.
    if (prev && prev !== id) {
      const old = sessions.get(prev);
      if (old) {
        fresh.queue.push(...old.queue);
        // Moved messages keep their solo status — siblings still lack copies.
        for (const m of old.queue) {
          if (old.soloMids.has(m.messageId)) fresh.soloMids.add(m.messageId);
        }
        unbindTopic(prev, old.topicId);
        sessions.delete(prev);
      }
      // A pending delivery confirmation follows the re-registered session, or
      // its timeout would see a dead sid and mis-route to the re-hold path.
      const pc = pendingConfirm.get(project);
      if (pc && pc.sid === prev) pc.sid = id;
      remapSentSessions(prev, id);
      turns.moved(prev, id); // what it said this turn still stands its mirror down
      const pf = pendingFin.get(prev);
      if (pf) {
        pendingFin.delete(prev);
        pf.sid = id;
        pendingFin.set(id, pf);
      }
      // Pending permission prompts follow the re-registered session too — the
      // posted buttons carry the old sid, but the entry now names the live one
      // (findPendingPermission bridges the old callback_data to it).
      for (const [key, pending] of [...pendingPermissions]) {
        if (pending.sessionId === prev) {
          pendingPermissions.delete(key);
          pending.sessionId = id;
          pendingPermissions.set(permKey(id, pending.requestId), pending);
        }
      }
    }
    // Messages that arrived while this project had no session at all.
    const held = heldInbox.get(project);
    if (held) {
      heldInbox.delete(project);
      persistHeld(heldInbox); // drained — drop it from the on-disk queue too
      fresh.queue.push(...held.msgs);
      // Drained messages go to THIS session only — no fan-out copies exist.
      for (const m of held.msgs) fresh.soloMids.add(m.messageId);
      log("held.drained", { sid: id, project, count: held.msgs.length });
      // The new session is about to process the drained queue — begin the turn
      // here (⏳ + re-arm the auto-mirror; the Stop hook / TTL returns it to 🟢).
      // Can't lean on the start hook: on a cold, starved console start it may be
      // killed by its timeout, and whatever this console said before it
      // re-registered would otherwise stand the mirror down for the answer to
      // the drained messages (phone shows 🟢, no reply).
      if (held.msgs.length > 0) beginTelegramTurn(project, id);
    }
    // A registration keyed to the config dir is almost always the process.cwd()
    // fallback (identity race), not a real project — the client self-heals by
    // re-registering once its identity resolves, but the tell belongs in the log.
    if (project === normalizePath(CONFIG_DIR)) {
      log("register.configdir", { sid: id });
      process.stderr.write(
        "telegram-topics leader: session registered as the config dir — likely a fallback identity; it should re-register itself shortly\n",
      );
    }
    log("register", { sid: id, project, prev: prev ?? "", sessions: sessions.size });
    refreshTopicStatus(project); // 🟢 live now
    return json({ sessionId: id, topicId });
  }

  const body =
    req.method === "POST"
      ? ((await req.json().catch(() => ({}))) as Record<string, unknown>)
      : {};
  const sid = (body.sessionId as string) ?? url.searchParams.get("sessionId") ?? "";
  const s = sessions.get(sid);
  if (!s) return json({ error: "unknown session" }, 404);
  s.lastActive = Date.now();
  // Refresh the session label if the caller carried one (reflects a mid-session
  // /rename); a no-op on requests that don't send it.
  if (typeof body.label === "string" && body.label.trim()) s.label = body.label.trim();

  try {
    if (path === "/send") {
      markSpoke(s); // the session spoke — its auto-mirror stands down
      const id = await sendText(s, String(body.text ?? ""), body.options as string[] | undefined);
      return json({ messageId: id });
    }
    if (path === "/sendFile") {
      markSpoke(s);
      const filePath = String(body.path);
      // Never upload channel state (the .env holds the token) even if asked —
      // the client-side guard alone would not protect a rogue local caller.
      assertSendable(filePath);
      const id = await sendFile(s, filePath, String(body.caption ?? ""));
      return json({ messageId: id });
    }
    if (path === "/react") {
      // Reactable: a message we sent into this topic, or a recent inbound
      // (user) message here — the natural "seen 👍" acknowledgement.
      const messageId = Number(body.messageId);
      const topic = topicForSentMessage(messageId) ?? inboundTopic.get(messageId);
      if (topic !== s.topicId) {
        return json(
          { error: "can only react to a recent message in this session's topic" },
          403,
        );
      }
      await bot.api.setMessageReaction(GROUP_CHAT_ID, messageId, [
        { type: "emoji", emoji: String(body.emoji) as never },
      ]);
      return json({ ok: true });
    }
    if (path === "/edit") {
      markSpoke(s); // managing its own Telegram message — mirror stands down
      const messageId = Number(body.messageId);
      if (topicForSentMessage(messageId) !== s.topicId) {
        return json({ error: "message not in this session's topic" }, 403);
      }
      // Same formatting pipeline as /send. An edit is a single message, so
      // text over the 4096 limit is truncated to the first chunk (the rest
      // would need new messages, defeating "edit in place"); the split keeps
      // entity offsets valid at the cut. Telegram drops an existing inline
      // keyboard on editMessageText unless re-sent — re-attach unconsumed
      // options so editing a pending question keeps its buttons.
      const formatted = mdToTelegram(String(body.text));
      const [head] = splitTelegram(formatted.text, formatted.entities);
      const opts = peekOptions(messageId);
      const reply_markup = opts?.length
        ? { inline_keyboard: opts.map((o, i) => [{ text: o, callback_data: String(i) }]) }
        : undefined;
      try {
        await bot.api.editMessageText(GROUP_CHAT_ID, messageId, head!.text, {
          entities: head!.entities,
          reply_markup,
        });
      } catch (e) {
        if (e instanceof GrammyError && e.error_code === 400 && /not modified/i.test(e.description)) {
          // Editing to identical content is a no-op, not a failure.
        } else if (e instanceof GrammyError && e.error_code === 400 && head!.entities) {
          // Entities Telegram rejects — retry unformatted.
          await bot.api.editMessageText(GROUP_CHAT_ID, messageId, head!.text, { reply_markup });
        } else {
          throw e;
        }
      }
      return json({ ok: true });
    }
    if (path === "/permissionAsk") {
      const requestId = String(body.requestId ?? "");
      if (!requestId) return json({ error: "requestId required" }, 400);
      const toolName = String(body.toolName ?? "tool");
      const description = String(body.description ?? "");
      const inputPreview = String(body.inputPreview ?? "");
      const preview = inputPreview ? `\n\n${truncate(inputPreview, 350)}` : "";
      // Every relay attempt is logged: "did the permission_request ever reach
      // the leader" was undiagnosable without this during a live incident.
      log("permission.ask", { sid: s.id, tool: toolName, requestId });
      let sentId: number;
      try {
        const sent = await bot.api.sendMessage(
          GROUP_CHAT_ID,
          `🔐 Permission: ${toolName}${preview}`,
          {
            message_thread_id: s.topicId,
            reply_markup: {
              inline_keyboard: [
                [{ text: "🔎 See more", callback_data: permCallbackData("more", s.id, requestId) }],
                [
                  { text: "✅ Allow", callback_data: permCallbackData("allow", s.id, requestId) },
                  { text: "❌ Deny", callback_data: permCallbackData("deny", s.id, requestId) },
                ],
              ],
            },
          },
        );
        sentId = sent.message_id;
      } catch (e) {
        return json({ error: String(e) }, 500);
      }
      pendingPermissions.set(permKey(s.id, requestId), {
        sessionId: s.id,
        requestId,
        messageId: sentId,
        toolName,
        description,
        inputPreview,
        createdAt: Date.now(),
      });
      refreshTopicStatus(s.project); // 🔔 blocked on the user

      if (pendingPermissions.size > 200) {
        const cutoff = Date.now() - 3600_000;
        for (const [k, v] of pendingPermissions) {
          if (v.createdAt < cutoff) pendingPermissions.delete(k);
        }
      }
      return json({ ok: true, messageId: sentId });
    }
    if (path === "/poll") {
      // Clamped below the server's idleTimeout — a longer wait would be cut
      // mid-poll by the socket, not resolved by the timer.
      const timeout =
        Math.min(Number(url.searchParams.get("timeout") ?? "25"), POLL_MAX_SEC) * 1000;
      if (s.queue.length === 0) {
        await new Promise<void>((resolve) => {
          s.waiter = resolve;
          // Identity guard: a stale timer from an earlier poll must not resolve
          // a newer poll's waiter (which would orphan the newer one forever).
          s.waiterTimer = setTimeout(() => {
            if (s.waiter === resolve) {
              s.waiter = null;
              s.waiterTimer = null;
              resolve();
            }
          }, timeout);
        });
      }
      const messages = s.queue.splice(0, s.queue.length);
      if (messages.length > 0) {
        // Observability for the last mile: the drain from the leader queue was
        // invisible, so "gate never opened" vs "pushed and lost client-side"
        // could not be told apart from the logs.
        log("poll.delivered", { sid: s.id, count: messages.length });
        armPendingConfirm(s, messages.filter((m) => m.type === "message"));
      }
      return json({ messages });
    }
    if (path === "/memwarn") {
      const rssMb = Math.round(Number(body.rssMb) || 0);
      log("mem.warn", { sid: s.id, project: s.project, rssMb });
      if (!s.memWarned) {
        s.memWarned = true;
        void bot.api
          .sendMessage(GROUP_CHAT_ID, memWarnNotice(s.label, rssMb), {
            message_thread_id: s.topicId,
          })
          .catch(() => {});
      }
      return json({ ok: true });
    }

    if (path === "/unregister") {
      const proj = s.project;
      const topicId = s.topicId;
      const reason = typeof body.reason === "string" ? body.reason.slice(0, 120) : "";
      // A graceful shutdown can still leave undrained messages (arrived after
      // the session's last poll) — rescue them exactly like the reaper does
      // instead of deleting them with the session.
      const orphans = s.queue.splice(0, s.queue.length);
      unbindTopic(s.id, topicId);
      sessions.delete(s.id);
      log("unregister", { sid: s.id, queued: orphans.length, reason });
      rescueOrphans(proj, topicId, orphans, (m) => s.soloMids.has(m.messageId));
      refreshTopicStatus(proj); // 💤 no session (or 📥 if messages are queued)
      // Console still alive in a few seconds, with no replacement server for
      // it → the session went deaf; tell the topic (see scheduleChannelLostCheck).
      if (s.pid) scheduleChannelLostCheck(s.pid, proj, topicId, s.label, reason);
      return json({ ok: true });
    }
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
  return json({ error: "not found" }, 404);
}

let bunServer: { stop: (closeActiveConnections?: boolean) => void } | null = null;
let reaperTimer: ReturnType<typeof setInterval> | null = null;
let steppingDown = false;

// Reaper cadence: dead entries clear within ~3 min worst-case (threshold +
// interval), so a crashed console frees its topic for autostart quickly; the
// graceful path (client unregister on shutdown) frees it instantly.
const SESSION_DEAD_MS = 120_000;
const REAPER_INTERVAL_MS = 60_000;

/**
 * Graceful step-down for the version hand-off: a newer session announced
 * itself, so this leader retires and lets it take the port. The short delay
 * lets the handoff response flush; the bot stops BEFORE the port is released,
 * or the new leader's first getUpdates would hit a 409 against our still-open
 * poll and immediately relinquish the leadership it just won.
 */
function scheduleStepDown(newerVersion: string): void {
  if (steppingDown) return;
  steppingDown = true;
  log("leader.handoff", { version: VERSION, newer: newerVersion });
  process.stderr.write(
    `telegram-topics leader: newer session v${newerVersion} > v${VERSION}, stepping down\n`,
  );
  setTimeout(async () => {
    if (botRunning) {
      botRunning = false;
      // A wedged getUpdates abort must not hold the port hostage forever —
      // the successor is bind-looping for only ~10s.
      await Promise.race([
        bot.stop().catch(() => {}),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
    }
    stopLeader();
  }, 250);
}

// After the poller dies (409: another consumer on the token; 401: token
// revoked) an immediate re-election in the same process just re-runs the same
// failure — an endless elect→die cycle burning CPU, disk flushes and API
// quota. The cooldown spaces the attempts.
let electionCooldownUntil = 0;

function pollerDeathCooldownMs(error: string): number {
  return /\b(409|401)\b/.test(error) ? 60_000 : 10_000;
}

// A per-process cooldown is NOT enough for 409/401: those mean the TOKEN has a
// competing consumer (another device, or a force-killed sibling whose
// getUpdates is still open server-side for ~50s). When one leader backs off and
// frees the port, a DIFFERENT local session — with no cooldown of its own —
// grabs it and collides again. With several sessions that became a leaderless
// 409 thrash (a new leader every ~20s for 15 min) that never let inbound
// recover. Persisting the cooldown makes every local session honor the same
// quiet window, so the competing/ghost poll times out and the next single
// retry succeeds instead of cascading. Benign network blips (10s) stay
// per-process; only token-level conflicts go cross-process.
function readSharedPollerCooldown(): number {
  try {
    const n = Number(readFileSync(POLLER_COOLDOWN_FILE, "utf8").trim());
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0; // absent / unreadable — no active cooldown
  }
}

function writeSharedPollerCooldown(until: number): void {
  try {
    writeFileSync(POLLER_COOLDOWN_FILE, String(until), { mode: 0o600 });
  } catch {
    // best-effort: the per-process cooldown still spaces THIS process's retries
  }
}

/**
 * Try to become the leader by binding the control port. Returns true if this
 * process is now the leader (bot + API running), false if the port is taken
 * (another leader already exists — caller should act as a follower).
 */
export async function tryBecomeLeader(): Promise<boolean> {
  if (Date.now() < electionCooldownUntil) return false;
  // Cross-process back-off: another local session just hit a token-level 409/401
  // and armed the shared cooldown. Don't grab the freed port and re-collide —
  // wait out the quiet window with everyone else.
  if (Date.now() < readSharedPollerCooldown()) return false;
  try {
    bunServer = Bun.serve({
      hostname: "127.0.0.1",
      port: CONTROL_PORT,
      fetch: handle,
      // Bun's default idleTimeout is 10s, counted while a response writes no
      // bytes — which is exactly what /poll's long-poll does for up to 30s.
      // Without this every long-poll dies mid-wait with an empty reply; the
      // client reads that as a dead leader and re-registers in an endless
      // loop, orphaning its queue (and every button tap routed to it).
      idleTimeout: LEADER_IDLE_TIMEOUT_SEC,
    });
  } catch (e: any) {
    if (e?.code === "EADDRINUSE" || /in use|address already/i.test(String(e))) {
      return false;
    }
    throw e;
  }

  // Synchronous, same tick as winning the port and before the bot starts: no
  // control request or Telegram update can ever observe an empty store, and
  // the previous leader flushed before releasing the port.
  loadSent();
  // Restore messages held for a session-less project across the hand-off (their
  // 30-min TTL is applied on load), so a message queued moments before a leader
  // change reaches the session that registers with the new leader.
  for (const [k, v] of loadHeld(HELD_TTL_MS)) heldInbox.set(k, v);

  // We own the port -> own the bot. Do NOT drop pending updates: across a
  // leadership hand-off we still want to deliver messages the user sent while
  // there was briefly no poller. Reactions require the bot to be a group admin.
  initBot();
  bot
    .start({
      allowed_updates: ["message", "callback_query", "message_reaction"],
    })
    .catch((e) => {
      // The long-poll loop terminated (e.g. Telegram 409 Conflict from an
      // overlapping getUpdates during hand-off, or 401 after a token rotation —
      // grammY treats both as fatal). bot.api (outbound) still works, which
      // would mask the failure: followers keep seeing the port bound and never
      // re-elect, so inbound would be dead forever. Relinquish leadership so the
      // next control request re-elects a fresh leader (this process or another).
      botRunning = false;
      const cooldownMs = pollerDeathCooldownMs(String(e));
      const until = Date.now() + cooldownMs;
      electionCooldownUntil = until;
      // Token-level conflict (409/401) — make ALL local sessions back off, not
      // just this process, or the next one re-collides and the thrash continues.
      const tokenConflict = /\b(409|401)\b/.test(String(e));
      if (tokenConflict) writeSharedPollerCooldown(until);
      log("poller.died", { error: String(e), cooldownMs, shared: tokenConflict });
      process.stderr.write(
        `telegram-topics leader: poller died, relinquishing leadership (re-election cooldown ${cooldownMs}ms): ${e}\n`,
      );
      stopLeader();
    });

  // Dead-session reaper + inbox disk reclaim. A live session's background
  // inbound loop calls /poll every ≤25 s (and every control call refreshes
  // lastActive), so 2 minutes of silence means the process is gone or wedged —
  // the old 3 h threshold let a dead entry keep "owning" its topic: inbound
  // was quietly queued to the corpse and autostart never fired (live
  // incident). A wedged-but-alive session that wakes later just re-registers
  // (its next /poll 404s, which the client handles).
  reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastActive > SESSION_DEAD_MS) {
        const proj = s.project;
        const topicId = s.topicId;
        const orphans = s.queue.splice(0, s.queue.length);
        // Messages the corpse polled out but never confirmed by a turn belong
        // to it too — fold them in (deduped) so confirmTimeout doesn't later
        // find a dead sid and rescue a second copy.
        const pc = pendingConfirm.get(proj);
        if (pc && pc.sid === id) {
          const have = new Set(orphans.map((m) => m.messageId));
          for (const m of pc.msgs) if (!have.has(m.messageId)) orphans.push(m);
          clearPendingConfirm(proj);
        }
        unbindTopic(id, topicId);
        sessions.delete(id);
        log("session.reaped", { sid: id, queued: orphans.length });
        // A corpse must not eat its undelivered messages: solo ones (drained /
        // rescued / moved — no fan-out copies anywhere) go to a live sibling;
        // with no sibling everything is re-held and the normal no-session
        // recovery (notice / autostart) kicks in.
        rescueOrphans(proj, topicId, orphans, (m) => s.soloMids.has(m.messageId));
        refreshTopicStatus(proj);
      }
    }
    for (const [project, held] of heldInbox) {
      if (now - held.at > HELD_TTL_MS) {
        heldInbox.delete(project);
        persistHeld(heldInbox); // expired — drop it from the on-disk queue too
        log("held.expired", { project, count: held.msgs.length });
        refreshTopicStatus(project); // 💤 no session — the queue is gone
        // Tell the user their queued messages timed out — a broken "queued"
        // promise is worse than an honest "please resend".
        const tid = projectTopicId(project);
        if (tid !== undefined) {
          void bot.api
            .sendMessage(
              GROUP_CHAT_ID,
              `⌛ ${held.msgs.length} queued message(s) expired without a session — resend when one is running.`,
              { message_thread_id: tid },
            )
            .catch(() => {});
        }
      }
    }
    // Per-topic subdirs + any legacy flat files; each entry guarded inside.
    reapInbox(INBOX_DIR, now, 24 * 3600 * 1000);
  }, REAPER_INTERVAL_MS);

  steppingDown = false;
  leaderSince = Date.now();
  log("leader.up", { pid: process.pid, port: CONTROL_PORT, version: VERSION });
  process.stderr.write(`telegram-topics: leader up on 127.0.0.1:${CONTROL_PORT}\n`);
  return true;
}

export function stopLeader(): void {
  if (bunServer) {
    log("leader.stopped", { pid: process.pid });
    // The successor can only bind after we release the port — flush first so
    // it always loads the final routing AND held-queue state (a message queued
    // here must survive the hand-off, not die with this process's memory).
    flushSent();
    flushHeld();
  }
  try {
    // Two-phase close. Graceful first: the listener closes immediately (port
    // frees for re-election) while in-flight requests complete — force-closing
    // here would sever an in-flight /send AFTER its Telegram call was issued,
    // and the client's retry against the new leader posts the message twice.
    // But graceful alone is a trap (reproduced live on Bun 1.3.12): pooled
    // keep-alive connections keep being served by THIS demoted process even
    // after a new leader binds the port — followers' back-to-back long-polls
    // never idle out, so they'd ride the dead leader forever, an error-free
    // inbound black hole. The delayed force-close severs those stragglers;
    // their clients then re-elect and re-register (the designed recovery).
    const server = bunServer;
    server?.stop();
    if (server) {
      const t = setTimeout(() => {
        try {
          server.stop(true);
        } catch {
          // already fully closed
        }
      }, 3000);
      (t as { unref?: () => void }).unref?.();
    }
  } catch {
    // already stopped
  }
  bunServer = null;
  // Drop the typing keepalive — a demoted leader must not keep poking the bot.
  if (typingTimer) {
    clearInterval(typingTimer);
    typingTimer = null;
  }
  typingUntil.clear();
  // Drop pending status-badge and activity-TTL timers too.
  for (const t of statusTimers.values()) clearTimeout(t.timer);
  statusTimers.clear();
  activityTracker.dispose();
  mirrorWatch.dispose();
  for (const t of hooklessTimers.values()) clearTimeout(t);
  hooklessTimers.clear();
  for (const p of pendingConfirm.values()) clearTimeout(p.timer);
  pendingConfirm.clear();
  lastActivityAt.clear();
  // A demoted leader must not fire a deferred autostart it armed while leading.
  for (const t of deferredAutostarts) clearTimeout(t);
  deferredAutostarts.clear();
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  // `bot` is only constructed by a process that won the port; a follower never
  // has one, so guard before stopping.
  if (botRunning) {
    botRunning = false;
    bot.stop().catch(() => {});
  }
}
