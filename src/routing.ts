// Pure helpers for the leader's inbound routing and callback parsing — extracted
// from leader.ts so they can be unit-tested without a live bot or control server.

// Long-poll ceiling the control API grants /poll, and the Bun.serve socket
// idle timeout that MUST outlive it. Bun kills a response that writes no bytes
// for idleTimeout seconds — with the 10s default every 25s long-poll died
// mid-wait, each client re-registered in a loop, and button taps routed into
// orphaned queues (live incident). The invariant test pins the relationship.
export const POLL_MAX_SEC = 30;
export const LEADER_IDLE_TIMEOUT_SEC = 40;

// Every control API response closes its connection. A pooled keep-alive
// connection outlives both a graceful stop and the delayed force-close
// (reproduced live on Bun 1.3.12): a back-to-back /poll loop never idles, so a
// demoted leader keeps serving it forever and inbound black-holes until some
// other call happens to open a fresh socket. Per-response close makes every
// request a fresh connect, so leader death surfaces as ECONNREFUSED within one
// poll cycle and the client re-elects. Loopback reconnects at this call rate
// cost nothing. The invariant test pins the header.
export const CONTROL_RESPONSE_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  connection: "close",
};

export type Callback =
  | {
      kind: "permission";
      behavior: "allow" | "deny" | "more";
      sessionId: string;
      requestId: string;
    }
  | { kind: "choice"; index: number }
  | { kind: "start"; topicId: number }
  | { kind: "raw"; data: string };

const PERM_RE = /^perm:(allow|deny|more):([^:]+):(.+)$/;
const START_RE = /^start:(\d+)$/;

/** Classify an inline-button callback_data payload. */
export function parseCallback(data: string): Callback {
  const perm = PERM_RE.exec(data);
  if (perm) {
    return {
      kind: "permission",
      behavior: perm[1] as "allow" | "deny" | "more",
      sessionId: perm[2]!,
      requestId: perm[3]!,
    };
  }
  const start = START_RE.exec(data);
  if (start) return { kind: "start", topicId: Number(start[1]) };
  if (/^\d+$/.test(data)) return { kind: "choice", index: Number(data) };
  return { kind: "raw", data };
}

/** callback_data for a "launch a session for this project" button. */
export function startCallbackData(topicId: number): string {
  return `start:${topicId}`;
}

/** Build the callback_data for a permission button (index-free, always short). */
export function permCallbackData(
  behavior: "allow" | "deny" | "more",
  sessionId: string,
  requestId: string,
): string {
  return `perm:${behavior}:${sessionId}:${requestId}`;
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// Per-topic status, rendered as a glyph prefixed to the topic NAME. The name is
// the only signal the Bot API surfaces in the topic *list* (chat actions show
// only inside an open topic; icon_color is create-only), so this is the one way
// to see at a glance, per project, whether Claude is WORKING, merely READY, or
// the CLI is off. Glyphs are shape-distinct (not same-shape colored circles) so
// they read at a glance in a tiny mobile topic list.
export type TopicStatus = "offline" | "queued" | "ready" | "working" | "attention";
const STATUS_GLYPH: Record<TopicStatus, string> = {
  working: "⏳", // Claude is actively processing a turn right now
  ready: "🟢", // session alive, turn finished, awaiting your input
  attention: "🔔", // session alive but blocked on YOU (permission prompt)
  queued: "📥", // messages waiting, no session to process them
  offline: "💤", // no session — the CLI is not running for this project
};
// Every glyph stripStatusGlyph must peel off before re-tagging — the current
// set PLUS the legacy 0.8.x glyphs (🟡 queued, ⚪ idle), so upgrading cleans old
// badges idempotently instead of stacking a second glyph.
const STRIP_GLYPHS = [...Object.values(STATUS_GLYPH), "🟡", "⚪"];

export function statusGlyph(status: TopicStatus): string {
  return STATUS_GLYPH[status];
}

/** Remove a leading status glyph (and following spaces) so re-tagging is idempotent. */
export function stripStatusGlyph(name: string): string {
  for (const g of STRIP_GLYPHS) {
    if (name.startsWith(g)) return name.slice(g.length).replace(/^\s+/, "");
  }
  return name;
}

/** Prefix a topic name with the glyph for `status`, replacing any existing one. */
export function withStatusGlyph(name: string, status: TopicStatus, sessionCount = 1): string {
  const base = stripStatusGlyph(name).replace(SESSION_COUNT_RE, "");
  return `${STATUS_GLYPH[status]} ${base}${sessionCount > 1 ? ` ×${sessionCount}` : ""}`;
}

/** The ` ×N` live-session suffix withStatusGlyph appends when a topic has 2+. */
const SESSION_COUNT_RE = /\s+×\d+$/;

/** Cache key for an applied topic badge: status plus live-session count, so a
 * count change re-renames the topic even when the status glyph is unchanged. */
export function badgeKey(status: TopicStatus, sessionCount: number): string {
  return `${status}#${sessionCount > 1 ? sessionCount : 1}`;
}

/**
 * Fold the raw per-topic signals into one status, applying precedence:
 * attention > working > ready > queued > offline. `working` and `attention`
 * require a live session (they describe what a session is doing); without one
 * the topic is queued (messages held) or offline.
 */
export function computeTopicStatus(x: {
  hasSession: boolean;
  working: boolean;
  queued: boolean;
  attention: boolean;
}): TopicStatus {
  if (x.hasSession && x.attention) return "attention";
  if (x.hasSession && x.working) return "working";
  if (x.hasSession) return "ready";
  if (x.queued) return "queued";
  return "offline";
}

/**
 * A per-pid session record Claude Code writes to <config>/sessions/*.json — the
 * only place the harness exposes a session's `/rename` name and its real cwd.
 */
export type SessionRecord = {
  sessionId?: string;
  name?: string;
  cwd?: string;
  updatedAt?: number;
  pid?: number;
  startedAt?: number;
};

/**
 * Pick one string field out of the session records: the record must match on
 * sessionId and, if a stale duplicate exists, the most recently updated one
 * with a non-empty value wins. Pure so it can be unit-tested without touching
 * the filesystem.
 */
export function pickSessionField(
  entries: SessionRecord[],
  sessionId: string,
  field: "name" | "cwd",
): string {
  let best = "";
  let bestAt = -1;
  for (const e of entries) {
    const v = e[field];
    if (e.sessionId === sessionId && typeof v === "string" && v.trim()) {
      const at = typeof e.updatedAt === "number" ? e.updatedAt : 0;
      if (at >= bestAt) {
        bestAt = at;
        best = v.trim();
      }
    }
  }
  return best;
}

/** A session's display name — its `/rename` value (see pickSessionField). */
export function pickSessionName(
  entries: SessionRecord[],
  sessionId: string,
): string {
  return pickSessionField(entries, sessionId, "name");
}

/**
 * Rewrite every map value equal to `from` to `to`. Used when a client
 * re-registers: message ownership recorded under its previous session id must
 * follow it, or replies and button taps on older messages route to a dead queue.
 */
export function remapValues<K, V>(map: Map<K, V>, from: V, to: V): void {
  for (const [k, v] of map) {
    if (v === from) map.set(k, to);
  }
}

/**
 * True when semver `a` is strictly newer than `b`. Non-numeric or missing
 * segments count as 0, so an absent client version ("") can never outrank a
 * real one. Drives the leader hand-off: strictness means equal versions never
 * trade leadership back and forth.
 */
export function isNewerVersion(a: string, b: string): boolean {
  const parse = (v: string): number[] =>
    v.split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * Deep link to a forum topic — tap-to-jump navigation from General (the
 * `/list` command). Private supergroup ids look like `-100<internal>`; the
 * `t.me/c/` form drops that prefix. Returns null when the id has no such
 * prefix (then there is no linkable form — callers fall back to plain text).
 */
export function topicLink(groupChatId: string, topicId: number): string | null {
  const m = /^-100(\d+)$/.exec(groupChatId.trim());
  return m ? `https://t.me/c/${m[1]}/${topicId}` : null;
}

/**
 * Decide what happens to a dead/departing session's undelivered messages.
 * Fan-out copies already sit in the siblings' queues, but a SOLO message
 * (drained from the held inbox, rescued earlier, or moved on re-register) was
 * delivered to that one session only — with live siblings it must be rerouted
 * to one of them, and with none everything is re-held for the next session.
 * Dropping solo messages on the "siblings have copies" assumption loses user
 * input the Bot API cannot recover (live incident: two held messages drained
 * into a session that died before its first poll were discarded because a
 * sibling registered 0.4 s after the drain).
 */
export function planRescue<M>(
  orphans: M[],
  hasSiblings: boolean,
  isSolo: (m: M) => boolean,
): { hold: M[]; reroute: M[] } {
  if (!hasSiblings) return { hold: orphans, reroute: [] };
  return { hold: [], reroute: orphans.filter(isSolo) };
}

/**
 * The Claude conversation id to match a console by: the one its session record
 * carries NOW, else the one it registered with. A console reports its id once,
 * at registration; `/resume` or `/clear` moves it to another conversation, and
 * the registered id then matches neither its Stop hook nor its sent messages.
 * An unreadable or empty record keeps the registered id. Pure.
 */
export function currentConversationId(
  registered: string | undefined,
  fromRecord: unknown,
): string | undefined {
  const fresh = typeof fromRecord === "string" ? fromRecord.trim() : "";
  return fresh || registered;
}

/**
 * Which session owns a mirrored answer, so a reply to it routes back to that
 * session instead of fanning out to every console on the topic. Prefer the
 * member whose Claude conversation id matches the mirror's; else a lone member
 * owns its mirror unambiguously; two-plus members with no id match yield
 * undefined — the reply fans out, exactly the pre-0.20.3 behaviour. Pure.
 */
export function pickMirrorOwner(
  members: { sid: string; claudeSessionId?: string }[],
  claudeSessionId?: string,
): string | undefined {
  if (members.length === 0) return undefined;
  if (claudeSessionId) {
    const m = members.find((x) => x.claudeSessionId === claudeSessionId);
    if (m) return m.sid;
  }
  return members.length === 1 ? members[0]!.sid : undefined;
}

/**
 * Which console a hook's signal (a mirror, a turn start) came from, for the
 * per-console "spoke this turn" state. Stricter than pickMirrorOwner: a lone
 * console whose conversation id is KNOWN and differs from the signal's is not
 * the sender — the signal came from a console that is not registered (its
 * Telegram link died, its hooks still run), and the lone console's own
 * messages must not stand that console's mirror down. A lone console is still
 * assumed when either id is unknown. Pure.
 */
export function pickSpeaker(
  members: { sid: string; claudeSessionId?: string }[],
  claudeSessionId?: string,
): string | undefined {
  if (claudeSessionId) {
    const m = members.find((x) => x.claudeSessionId === claudeSessionId);
    if (m) return m.sid;
  }
  if (members.length !== 1) return undefined;
  const only = members[0]!;
  return !claudeSessionId || !only.claudeSessionId ? only.sid : undefined;
}

/**
 * Which LIVE session a reply / button tap / reaction on a bot message belongs
 * to. The recorded sid wins while it is alive. When it is gone (the console
 * was restarted: a new server process registers under a fresh sid with no
 * `prev`), fall back to the Claude conversation id stored with the message —
 * `--continue` keeps it — but only when exactly ONE live session on the topic
 * carries it; zero or several (two consoles resumed from one conversation)
 * yield undefined and the message fans out as before. Pure.
 */
export function pickReplyOwner(
  rec: { sessionId?: string; claudeSessionId?: string },
  live: { sid: string; topicId: number; claudeSessionId?: string }[],
  topicId?: number,
): string | undefined {
  if (rec.sessionId && live.some((x) => x.sid === rec.sessionId)) return rec.sessionId;
  if (!rec.claudeSessionId) return undefined;
  const same = live.filter(
    (x) =>
      x.claudeSessionId === rec.claudeSessionId &&
      (topicId === undefined || x.topicId === topicId),
  );
  return same.length === 1 ? same[0]!.sid : undefined;
}

/**
 * Split alive consoles into BOOTING (young — still starting up, about to
 * register: a spawn would duplicate the conversation, so autostart waits) and
 * ZOMBIES (old and still unregistered — deaf/wedged, not recovering: must be
 * cleared so a stuck console can't strand the topic). A console with no known
 * start time is treated as a zombie (can't prove it's booting). Pure.
 */
// Telegram service messages arrive on the same "message" update as user text
// but carry NO user content — a pin, a forum-topic event, a member change, a
// video-chat event. Forwarding one to the session spuriously wakes it (live:
// a pinned message reached telebot as "[non-text message]" and triggered a
// turn). These are the service fields whose mere presence marks such a message.
const SERVICE_MESSAGE_KEYS = [
  "pinned_message",
  "new_chat_members",
  "left_chat_member",
  "new_chat_title",
  "new_chat_photo",
  "delete_chat_photo",
  "group_chat_created",
  "supergroup_chat_created",
  "channel_chat_created",
  "message_auto_delete_timer_changed",
  "migrate_to_chat_id",
  "migrate_from_chat_id",
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
  "video_chat_scheduled",
  "video_chat_started",
  "video_chat_ended",
  "video_chat_participants_invited",
  "write_access_allowed",
  "users_shared",
  "chat_shared",
  "boost_added",
  "proximity_alert_triggered",
] as const;

/** True for a Telegram service message (a pin, a forum-topic event, a member
 * or chat change) — carries no user prompt, so the bridge must not forward it
 * to the session. Pure. */
export function isServiceMessage(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg) return false;
  return SERVICE_MESSAGE_KEYS.some((k) => msg[k] !== undefined && msg[k] !== null);
}

export function partitionConsoles<C extends { startedAt: number | null }>(
  alive: C[],
  now: number,
  bootMs: number,
): { booting: C[]; zombies: C[] } {
  const booting: C[] = [];
  const zombies: C[] = [];
  for (const c of alive) {
    if (c.startedAt !== null && now - c.startedAt < bootMs) booting.push(c);
    else zombies.push(c);
  }
  return { booting, zombies };
}

// --- Inbound attachments ---

/** A media duration, compact: `12s`, `3m05s`, `1h02m03s`. Anything that is
 * not a number reads as 0. */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (h > 0) return `${h}h${pad(m)}m${pad(s)}s`;
  if (m > 0) return `${m}m${pad(s)}s`;
  return `${s}s`;
}

// Extension for a downloaded media file, from the MIME type Telegram reports
// (a voice note is `audio/ogg`; music and video carry whatever was uploaded).
// Unknown or absent → the kind's default.
const MIME_EXT: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
};
function mediaExt(mime: string | undefined, fallback: string): string {
  const key = (mime ?? "").replace(/;.*$/, "").trim().toLowerCase();
  return MIME_EXT[key] ?? fallback;
}

/** The message fields the attachment picker reads — a structural subset of
 * grammy's `Message`, so tests can pass plain objects. */
export type AttachmentMessage = {
  caption?: string;
  document?: { file_id: string; file_name?: string };
  photo?: { file_id: string }[];
  voice?: { file_id: string; duration: number; mime_type?: string };
  audio?: {
    file_id: string;
    duration: number;
    file_name?: string;
    title?: string;
    mime_type?: string;
  };
  video?: { file_id: string; duration: number; file_name?: string; mime_type?: string };
  video_note?: { file_id: string; duration: number };
};

export type InboundAttachment = {
  kind: "document" | "photo" | "voice" | "audio" | "video" | "video_note";
  /** Telegram file id to download. */
  fileId: string;
  /** Name to save the download under (the downloader sanitizes and prefixes it). */
  filename: string;
  /** What the session reads: a bracketed label plus the caption, e.g.
   * `[voice 12s] call me back`. The leader appends ` saved:<path>` once the
   * download succeeds (withSavedPath). */
  text: string;
};

/**
 * The one downloadable attachment of a Telegram message (a message carries at
 * most one), or null for plain text and for media the bridge does not download
 * (a sticker, a contact, a poll…) — those keep the `[non-text message]`
 * placeholder. Documents and photos keep their labels verbatim; a voice note,
 * an audio file, a video or a video note gets a label with its duration, since
 * the session cannot tell a 5 s note from a 40 min recording by the path.
 * Pure.
 */
export function inboundAttachment(m: AttachmentMessage): InboundAttachment | null {
  const caption = m.caption ?? "";
  if (m.document) {
    const name = m.document.file_name ?? "file";
    return {
      kind: "document",
      fileId: m.document.file_id,
      filename: name,
      text: `[file: ${name}]${caption ? " " + caption : ""}`,
    };
  }
  if (m.photo?.length) {
    // Telegram lists sizes ascending — the last one is the largest.
    const largest = m.photo[m.photo.length - 1]!;
    return {
      kind: "photo",
      fileId: largest.file_id,
      filename: "photo.jpg",
      text: `[photo]${caption ? ": " + caption : ""}`,
    };
  }
  const tail = caption ? " " + caption : "";
  if (m.voice) {
    return {
      kind: "voice",
      fileId: m.voice.file_id,
      filename: `voice.${mediaExt(m.voice.mime_type, "ogg")}`,
      text: `[voice ${formatDuration(m.voice.duration)}]${tail}`,
    };
  }
  if (m.audio) {
    const name = m.audio.file_name ?? m.audio.title;
    const dur = formatDuration(m.audio.duration);
    return {
      kind: "audio",
      fileId: m.audio.file_id,
      filename: m.audio.file_name ?? `audio.${mediaExt(m.audio.mime_type, "mp3")}`,
      text: `[audio${name ? `: ${name}, ` : " "}${dur}]${tail}`,
    };
  }
  if (m.video) {
    const name = m.video.file_name;
    const dur = formatDuration(m.video.duration);
    return {
      kind: "video",
      fileId: m.video.file_id,
      filename: name ?? `video.${mediaExt(m.video.mime_type, "mp4")}`,
      text: `[video${name ? `: ${name}, ` : " "}${dur}]${tail}`,
    };
  }
  if (m.video_note) {
    return {
      kind: "video_note",
      fileId: m.video_note.file_id,
      filename: "video_note.mp4",
      text: `[video note ${formatDuration(m.video_note.duration)}]${tail}`,
    };
  }
  return null;
}

/** Appends the local path the session should open. A failed, oversized or
 * slow download (downloadFile → null) leaves the label alone, so the message
 * still says what arrived — the contract documents and photos already had. */
export function withSavedPath(text: string, path: string | null): string {
  return path ? `${text} saved:${path}` : text;
}

// --- Incoming native rich messages (Bot API 10.2) ---
//
// A forwarded rich message — anything the bot sent via sendRichMessage, e.g. a
// table — arrives with its content in `message.rich_message.blocks`, NOT in
// `message.text`. The handler read only text/caption, so such a forward became
// `[non-text message]` with no content (live incident: a forwarded analysis was
// lost, and the session then read other topics' files hunting for it). This
// flattens the block tree to plain text so the session gets the words — not a
// faithful re-render, but the headings, paragraphs, list items and table cells.
// Defensive and structural (walks unknown shapes, never throws, "" on junk) so
// an unforeseen block type can never break inbound.

/** Flatten a RichText node (string | array | a {text}/leaf object) to a string. */
export function richTextToString(rt: unknown): string {
  if (rt == null) return "";
  if (typeof rt === "string") return rt;
  if (Array.isArray(rt)) return rt.map(richTextToString).join("");
  if (typeof rt === "object") {
    const o = rt as Record<string, unknown>;
    if (o.text != null) return richTextToString(o.text); // bold/italic/url/… wrap text
    if (typeof o.alternative_text === "string") return o.alternative_text; // custom emoji
    if (typeof o.expression === "string") return o.expression; // inline math
  }
  return "";
}

function richBlockToText(b: unknown): string {
  if (b == null || typeof b !== "object") return "";
  const o = b as Record<string, unknown>;
  const type = o.type;
  if (type === "divider") return "---";
  if (type === "table") {
    const rows = Array.isArray(o.cells) ? o.cells : [];
    const body = rows
      .map((row) =>
        (Array.isArray(row) ? row : [])
          .map((cell) => {
            const c = cell as Record<string, unknown> | null;
            return c && c.text != null ? richTextToString(c.text) : "";
          })
          .join(" | "),
      )
      .join("\n");
    const cap = o.caption != null ? richTextToString(o.caption) : ""; // table caption is RichText
    return cap ? `${body}\n${cap}` : body;
  }
  if (type === "list") {
    const items = Array.isArray(o.items) ? o.items : [];
    return items
      .map((it) => {
        const i = (it ?? {}) as Record<string, unknown>;
        const label = typeof i.label === "string" && i.label ? `${i.label} ` : "";
        return (label + richBlocksToText(i.blocks)).trim();
      })
      .filter(Boolean)
      .join("\n");
  }
  if (type === "details") {
    return [richTextToString(o.summary), richBlocksToText(o.blocks)].filter(Boolean).join("\n");
  }
  if (Array.isArray(o.blocks)) {
    // blockquote / collage / slideshow: nested blocks, caption is a {text} object
    const body = richBlocksToText(o.blocks);
    const capObj = o.caption as Record<string, unknown> | undefined;
    const cap = capObj && typeof capObj === "object" ? richTextToString(capObj.text) : "";
    return cap ? `${body}\n${cap}` : body;
  }
  if (o.text != null) return richTextToString(o.text); // paragraph/heading/pre/footer/pullquote
  if (o.caption && typeof o.caption === "object") {
    // media block (photo/video/audio/…): only its caption carries words
    return richTextToString((o.caption as Record<string, unknown>).text);
  }
  if (typeof o.expression === "string") return o.expression; // math block
  return "";
}

function richBlocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map(richBlockToText)
    .filter((s) => s.trim())
    .join("\n\n");
}

/** Plain-text rendering of an incoming rich message's blocks, or "" when there
 * is nothing readable. Accepts the raw `message.rich_message`. */
export function richMessageToText(rich: unknown): string {
  if (rich == null || typeof rich !== "object") return "";
  return richBlocksToText((rich as Record<string, unknown>).blocks).trim();
}

/**
 * Topic notice when a session's MCP server exited while its console is still
 * running: that console has silently lost Telegram (no inbound, no mirror) and
 * Claude Code will not bring the server back on its own.
 */
export function channelLostNotice(label: string, reason: string): string {
  const who = label ? `Session «${label}»` : "This session";
  const why = reason ? ` (${reason})` : "";
  return (
    `⚠️ ${who} lost its Telegram link: its MCP server exited${why} while the console is still running. ` +
    "Until it is reconnected (/mcp → telegram-topics → reconnect) or restarted, messages here won't reach it " +
    "and its answers won't be mirrored — a new message here autostarts a fresh console instead (the old one is closed)."
  );
}

/** Topic notice when a session's server has grown past the memory warn mark. */
export function memWarnNotice(label: string, rssMb: number): string {
  const who = label ? `Session «${label}»` : "This session";
  return `⚠️ ${who}: its Telegram bridge process has grown to ${rssMb} MB (a slow leak; it keeps working). Restart this console when convenient.`;
}

/**
 * Header naming which console an answer came from, for a topic served by 2+
 * sessions: "«name»" (plus " #k" by registration order when two share a name).
 * Empty for a single session, or when the owner is unknown — never guess.
 */
export function sessionHeader(
  members: Array<{ sid: string; label: string }>,
  ownerSid: string | undefined,
): string {
  if (members.length < 2 || !ownerSid) return "";
  const idx = members.findIndex((m) => m.sid === ownerSid);
  if (idx === -1) return "";
  const label = members[idx]!.label.trim() || `#${idx + 1}`;
  const dup = members.filter((m) => m.label.trim() === members[idx]!.label.trim()).length > 1;
  return `«${label}${dup && members[idx]!.label.trim() ? ` #${idx + 1}` : ""}»`;
}

/**
 * Which console(s) a topic command (/stop, /fin) addresses. Sent as a reply to
 * a console's message it means that console alone; sent plain it means the
 * topic. A reply whose console cannot be told (the user's own message, a
 * leader notice, a console that is gone) is "unknown" — never widened to
 * "all": closing every console because one reply could not be resolved would
 * be the worst reading of an ambiguous command. Pure.
 */
export function pickCommandTarget(
  liveSids: string[],
  reply: { owner?: string } | undefined,
): { kind: "all" } | { kind: "one"; sid: string } | { kind: "unknown" } {
  if (!reply) return { kind: "all" };
  if (reply.owner && liveSids.includes(reply.owner)) return { kind: "one", sid: reply.owner };
  return { kind: "unknown" };
}

/**
 * Did the turn that just ended (a Stop hook's /mirror post) carry out the
 * `fin` a session was sent? Two questions. WHOSE turn: the conversation ids
 * must agree; when either side has none, only a topic's sole console can be
 * meant. WHICH turn: a current hook lists the Telegram message ids its turn
 * consumed, and the command's id must be among them — a console that was busy
 * ends its earlier turn first, and closing it there would lose the `fin`. An
 * older hook sends no list; then the first turn end a few seconds after the
 * command counts. Pure.
 */
export function finTurnMatches(
  pending: { mid: number; armedAt: number; claudeSessionId?: string; soleSession: boolean },
  ended: { claudeSessionId?: string; inboundMids?: unknown; now: number },
): boolean {
  if (pending.claudeSessionId && ended.claudeSessionId) {
    if (pending.claudeSessionId !== ended.claudeSessionId) return false;
  } else if (!pending.soleSession) {
    return false;
  }
  if (Array.isArray(ended.inboundMids)) return ended.inboundMids.includes(pending.mid);
  return ended.now - pending.armedAt >= 3000;
}
