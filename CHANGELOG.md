# Changelog

## 0.23.5 — 2026-12-31

- **A reply to a console's answer no longer goes to every console when that
  console re-registered while the answer was on its way to Telegram.** Two
  consoles shared a topic. An answer reached the leader; 5 ms later its
  console re-registered under a new session id (after a failed poll);
  Telegram confirmed the message 250 ms after that. The leader recorded the
  message under the id captured before the send — already dead, and already
  past the remap of that console's messages — and with no conversation id,
  because it looked that up in the session record that was gone by then. A
  reply to the message matched no console and fanned out to both. The sent
  store now remembers re-registrations and files a late record under the id
  the session goes by now (`src/sent.ts`), for mirrored answers and for
  messages a console sends itself; the mirror takes the conversation id
  before the send. Messages already recorded that way stay unattributed.
  Leader-side: it needs a 0.23.5 leader, not a console restart.

## 0.23.4 — 2026-12-30

- **One console's own message no longer costs another console its answer.**
  Two consoles shared a topic. One sent an interim message by hand
  (`send_message`); seven seconds later the other ended its turn, its answer
  reached the leader — and the leader dropped it (`mirror … skipped: true`).
  The "this console spoke for itself this turn, the mirror stands down" flag
  was kept per project, so any console's message stood down every console's
  mirror until the next turn start. Two answers of one console were lost that
  way within 30 hours. The flag, and the "same text already mirrored" check, are
  now kept per console (`src/turnledger.ts`): a mirror stands down only when
  the console it came from spoke itself; a mirror the leader cannot attribute
  is posted — a possible repeat beats a lost answer. The `mirror` log line
  names the console (`sid`). Leader-side: it applies to consoles that are
  already open once a 0.23.4 leader runs.
- **The start of one console's turn no longer resets another console.** The
  `start` hook now sends the conversation id of its payload, and a Telegram
  reply starts the turn only of the console it went to, so a console that
  posted its own message is not mirrored a second time because a sibling
  began a turn. A start hook older than this version names no console and
  still resets the whole project. Hooks load when a console starts: a console
  opened before this version keeps the old hook until it is restarted.

## 0.23.3 — 2026-12-29

- **An answer is no longer lost when the hook's connection to the leader is
  refused or reset.** A console answered a Telegram message, the leader got
  the turn's `idle`, and the `/mirror` request with the answer never arrived:
  the topic turned 🟢 with no reply and nothing was logged. The hooks retried
  only a timeout and took every other failure for "no leader running".
  Reproduced on that machine, where a connection filter holds a new process's
  first loopback connection for 1.3–2.2 s: a fresh process's first connect to a
  listening test port came back `ConnectionRefused` after 2.2 s; its next
  attempt connected within 60 ms. The hooks now retry every failure and record a final loss
  with its error (`hook.post.lost` / `hook.post.retried` in `client.log` carry
  `error`). A refused connection is retried wherever the channel is set up (a
  bot token in the environment or a channel `.env`); a machine with the plugin
  merely installed still fails at once and stays silent. Applies to the mirror
  and to the turn-boundary signals (`start`, `idle`, `failed`).
- **The topic says so when a turn ends without its answer.** A Telegram
  message (or a tapped button) routed to a console means the turn owes the
  topic an answer. If the turn ends and neither a mirror nor a message sent by
  the session arrives within 30 s, the leader posts "⚠️ The turn ended, but its
  answer did not reach this topic — read it in the console." and logs
  `mirror.missing` (`src/mirrorwatch.ts`). With several consoles on one topic
  it only logs.
- Hooks load when a console starts: a console opened before this version keeps
  the old hooks until it is restarted. The notice needs a 0.23.3 leader.

## 0.23.2 — 2026-12-23

- **Answers reach Telegram again from a console with a very large
  transcript.** The Stop hook read the whole transcript to rebuild the turn.
  One console's transcript had grown to 2.19 GB; past 2 GiB Bun does not throw,
  it panics (`integer does not fit in destination type`), so the hook died
  before posting and every answer of that console silently stayed in the
  terminal. The hook now reads only the end of the file — 1 MiB, widened
  fourfold until it holds the start of the turn, 256 MiB at most
  (`src/transcripttail.ts`). On that transcript: 6 ms instead of a crash, same
  text. Hooks load when a console starts: a console opened before this version
  keeps the old hook until it is restarted.

## 0.23.1 — 2026-12-23

- **A reply reaches one console again after that console changed
  conversation.** A console reports its Claude conversation id once, when it
  registers. After `/resume` or `/clear` it is on another conversation, and the
  leader matched its answers against the old id: alone on the topic that did
  not matter, but as soon as a second console joined, its answers were tracked
  to nobody and every reply to them went to all consoles. The leader now
  re-reads the id from the console's session record before attributing an
  answer, routing a reply, or closing a console on `/fin`
  (`session.conversation.changed` in `leader.log`). Messages sent before the
  upgrade stay untracked.

## 0.23.0 — 2026-12-20

- **`/stop` asks the console to quit instead of killing it.** The leader used
  to `taskkill /T /F` the claude process tree: no transcript flush, no
  SessionEnd hooks, no orderly shutdown of the MCP servers. It now attaches to
  the session's console and types what a person would — `Esc` (interrupts a
  running turn, dismisses a dialog), `Ctrl+U`, `/exit`, `Enter` — waits for the
  process to end and retries twice. Probed live on Claude Code 2.1.353: an idle
  console and one in the middle of a tool call both quit on the first attempt;
  a console Ctrl+C written into the input is ignored, hence `/exit`. The kill
  remains as the fallback (reported in the topic). A console the leader
  launched (`cmd /k title tg_…`) gets `exit` typed after claude is gone, so its
  tab closes; any other shell is left alone. `/new` uses the same path.
- **`/stop` as a reply closes only that console.** Plain `/stop` still closes
  every console on the topic. A reply whose console cannot be told (your own
  message, a leader notice, a console that is gone) is refused — never widened
  to all.
- **`/add`** launches one more fresh console (no `--continue`) next to the
  running ones. `/new` closes them all first and `/start` refuses while one is
  live, so there was no way to do this from the phone.
- **`/fin`** sends one console the word `fin` and closes it when the turn that
  handled it has ended. The Stop hook now reports the Telegram message ids its
  turn consumed (`inboundMids`), so a console that was busy is not closed after
  its earlier turn. Consoles on an older hook send no list; there the first
  turn end after the command counts.
- **`/fg` as a reply** raises that console instead of the most recently
  registered one.

## 0.22.7 — 2026-12-15

- **`/fg` finds the tab of a busy console.** The helper wrote a marker into
  the console title once per probe and then listed the Windows Terminal tabs.
  Live: with 24 tabs in two windows the listing took 550–700 ms, a working
  claude redrew its title in the meantime, and `/fg` answered
  "tab-not-found". The marker is now held by a background thread (rewritten
  every 15 ms) for the whole search and released before the title is restored.

## 0.22.6 — 2026-12-10

- **The hooks wait 6 s per attempt (was 2 s).** Live: a local firewall delayed
  every new loopback connection by 1.4–2.3 s, so all attempts of 0.22.5 timed
  out before the connection was even established and answers were still lost
  (`hook.post.lost`). The worst case of the mirror hook is now about 18.5 s,
  so hook timeouts in `hooks.json` are 60 s (were 30 s).

## 0.22.5 — 2026-12-09

- **A briefly unresponsive leader no longer costs the answer.** The Stop hooks
  gave the leader one 2 s attempt and swallowed the failure. Live: two consoles
  finished a turn in the same second, the leader did not answer for about
  2.5 s, and one console's 4 000-character answer never reached Telegram while
  its topic stayed on ⏳ — with nothing recorded anywhere. The mirror hook now
  makes up to three attempts and the turn-boundary activity signals two
  (`hooks/post.ts`). Only a timeout is retried: a refused connection means no
  leader is running and still fails at once, so sessions without the channel
  pay nothing. A retry of a request the leader did receive is harmless — the
  leader already drops a mirror that repeats the turn's last text.
- **A lost signal is now recorded.** When every attempt times out the hook
  writes `hook.post.lost` to `client.log` (path, project, state or text length
  — never the text); a delivery that needed a retry writes
  `hook.post.retried`.
- Hook timeouts in `hooks.json` are 30 s (were 15 s) to keep the same margin
  over the hooks' longer worst case.

## 0.22.4 — 2026-12-01

- **A finished turn no longer leaves the topic on ⏳.** The activity hook gave
  its request to the leader 300 ms. On a machine with a connection filter
  (live: Portmaster) every new loopback connection takes 185–270 ms to set up,
  so about a third of the `idle` signals missed the budget and were dropped
  silently — the reply arrived, the badge kept saying "working". The budget is
  now 2 s, the same as the mirror hook. Tool calls do not wait for it (the
  heartbeat hook is async).
- **The 15-minute fallback to 🟢 survives a system time change.** It compared
  a wall-clock deadline when its timer fired; a time sync that stepped the
  clock back by one second made two armed fallbacks conclude "not yet" and,
  being one-shot, never run again — two topics showed ⏳ for hours. The
  fallback now relies on the timer alone (`src/activity.ts`).

## 0.22.3 — 2026-11-29

- **A console start no longer contacts the npm registry.** The launch line ran
  `bun install` unconditionally, so every start opened a burst of connections
  to `registry.npmjs.org` (256 in one minute in a firewall log) only to find
  nothing to do — a network dependency and a start delay on each launch, and a
  chance to pull a changed package. The launch line now runs
  `scripts/ensure-deps.ts`, which installs only when `node_modules` is
  missing or the lockfile / declared dependencies differ from the stamp left
  by the last successful install (`node_modules/.deps-stamp`). The first start
  after an install or upgrade still installs once and needs network access.
  The installer's output goes to stderr, keeping stdout for the MCP protocol.

## 0.22.2 — 2026-11-29

- **A reply finds its console again after the console was restarted.** Message
  ownership was keyed only by the session id the leader mints per server
  process. Restarting a console (new process, `--continue`) registers a fresh
  id with no `prev`, so every message it had sent before pointed at a dead id
  and a reply to one fanned out to all consoles on the topic (live: two
  restarted consoles both received a reply meant for one). Each sent message
  now also records the sender's Claude conversation id, which `--continue`
  keeps; when the recorded session id is gone, the reply (and a button tap or
  reaction) goes to the one live session on that topic with the same
  conversation id. Zero or several matches still fan out. Messages sent before
  this version carry no conversation id and keep the old behaviour.
- `inbound.message` in `leader.log` now records `replyTo` and `replyOwner`, so
  a fanned-out reply can be explained from the log.

## 0.22.1 — 2026-11-26

- **`/fg` no longer hides the terminal window.** Since 0.21.1 the helper
  called `ShowWindow(h, SW_SHOW)`. It is spawned hidden (`windowsHide`, i.e.
  `STARTUPINFO.wShowWindow = SW_HIDE`), and Windows replaces a process's first
  `SW_SHOW` with the startup command — so the call hid the Windows Terminal
  window instead of showing it: gone from the screen and the taskbar, tabs and
  sessions alive, log line still `terminal front`. The `SW_SHOW` is removed (the target is visible by construction), a guard
  re-shows the window with `SW_SHOWNOACTIVATE` if it ever ends up hidden, and
  a test pins the helper to `SW_RESTORE` / `SW_SHOWNOACTIVATE` only.
  Recovery for a window already hidden: `ShowWindow(hwnd, 4)` from any
  normally started process.

## 0.22.0 — 2026-11-23

- **Topics served by several consoles say so, and say who answered.** The
  topic name gains ` ×N` next to the status glyph when 2+ sessions are live
  (the badge cache now keys on status + count, so a count change renames even
  when the glyph is unchanged). Auto-mirrored answers — most of the traffic —
  carried no session tag at all; they now open with a bold `«name»` header
  when the topic has 2+ sessions and the answer's owner is known (never
  guessed). Manual sends use the same header. The name is re-read from the
  owner's Claude Code session record on every answer, so `/rename` in a
  console shows up immediately; twin names get ` #k` by registration order.

## 0.21.1 — 2026-11-23

- **`/fg` now actually raises the window.** Windows' foreground lock let the
  background helper's `SetForegroundWindow` return success while the window
  stayed behind (live: the tab was selected, Telegram kept the front). The
  helper now joins the foreground thread's input queue before raising and
  activating, checks `GetForegroundWindow`, and if still refused toggles
  TOPMOST so the window is at least visibly on top; the reply says which.
  Verified live: the window became the foreground one.

## 0.21.0 — 2026-11-23

- **`/fg` in a project's topic brings its console to the front on the
  machine.** With dozens of sessions in Windows Terminal tabs named mostly
  "Claude Code", finding the right one by eye is slow. The leader already knows
  each session's claude pid; a windowless PowerShell helper attaches to that
  console, briefly sets its title to a unique marker (re-applied on every probe,
  since a busy claude animates its title), finds the tab showing the marker via
  UI Automation, selects it, raises the window (restoring it if minimized) and
  restores the title. A classic console window (class `ConsoleWindowClass`) is
  raised directly; WT's pseudo-console window reports itself visible, so the
  window class, not visibility, decides the path. Several sessions on one topic:
  the most recently registered. Replies 🖥 on success, with the reason on
  failure (dead pid, tab not found). Verified live on two WT tabs.

## 0.20.25 — 2026-11-23

- **A code block nested in a list item no longer wrecks the rest of the
  message.** The formatter recognized a fence only at column 0, but inside a
  numbered item the model indents it by the item's width (three spaces
  after `3. …`). The unrecognized fence's backticks then paired up as inline code
  with a later backtick, so everything in between came out as one monospace run
  with raw `**` markers. Fences may now be indented; the body is dedented by the
  fence's own indent (deeper relative indentation is kept) and an indented
  closing fence closes it. The table detector and the rich-message normalizer
  use the same rule, so a table inside an indented fence stays verbatim.

## 0.20.24 — 2026-10-27

- **The memory leak is named and fixed: parallel GC marker threads.** Two days
  of `mem.sample` showed the JS heap flat at 7 MB / ~100k objects in every
  follower while private bytes reached 4.5–7.8 GB (working set 0.9–1.7 GB) —
  the growth was native. Per-second sampling of a live follower found a burst on
  every poll cycle (~26 s): +8 threads, +50 MB, ~3 s of CPU, gone ~10 s later —
  a collection with bun's default 8 GC markers, whose 7 helper threads idle out
  between cycles and are respawned each time, leaving part of their memory and
  a thread handle behind (2168 thread handles on 21 live threads). Followers
  leaked ~200 MB/h of private bytes; the leader, whose helpers stay busy, about
  a third. Replayed on a stub-leader harness: `BUN_JSC_numberOfGCMarkers=1`
  removes the bursts entirely (JIT off and the GC timer off do not). The start
  script now pins that option, and the forced `Bun.gc(true)` above 400 MB —
  a second collection every 30 s that doubled the rate once a process crossed
  it — is gone. `mem.sample` carries `gcMarkers` so the knob's presence is
  visible per process. Applies to servers started after the update (new `cct`
  or `/mcp` reconnect); running ones keep their rate.

## 0.20.23 — 2026-10-25

- **The memory watchdog no longer kills the bridge.** Live outage: every
  per-session MCP server self-terminated at RSS 1501 MB (`mem.restart` in
  client.log — hh and system after 32.5 h, newrelic after 42.5 h, and finally
  the leader, greensms_my, after 50 h). Claude Code never restarts a dead MCP
  server, so each exit left a running console that had silently lost Telegram
  (no inbound, no mirror); when the last one was the leader there was nobody to
  take over and inbound was dead for hours. 31 such self-restarts since
  2026-10-01 — the 0.20.13 "restart gracefully, autostart respawns" assumption
  only ever held by killing the user's console on the next message. The
  watchdog now never exits over memory: forced GC when elevated stays; past
  1500 MB it logs `mem.high` once and asks the leader to post a one-time topic
  heads-up (`⚠️ … grown to N MB … restart this console when convenient`).
- **Heap snapshots name the leak.** The leak is ~30–40 MB/h in production,
  role- and traffic-independent, and does not reproduce in isolation (3000
  fast polls, 300 two-second long-polls and 5000 MCP ping ticks all stay flat).
  `mem.sample` now goes to client.log every 30 min (10 min once
  warned): RSS, JS heap, extra (native) memory, object counts and the ten
  object types that grew most since the previous sample (`src/memstats.ts`,
  tested) — enough to tell a JS-side leak (which type) from a native one.
- **Leader: a console that outlived its server is reported.** `/unregister`
  carries the shutdown reason (logged); if the session's claude process is still
  alive 8 s later with no replacement server registered (a plugin reload has
  one), the leader logs `session.deaf` and posts `⚠️ Session «…» lost its
  Telegram link: its MCP server exited (reason) while the console is still
  running …` with the way back (`/mcp` reconnect or restart; a new message
  autostarts a fresh console). 5-minute cooldown per topic.

## 0.20.22 — 2026-10-23

- **Activity hooks no longer get killed at 5s on a cold console start, and the
  per-tool-call heartbeat runs in the background.** Live incident (`hh`,
  autostarted with `--continue` on two held messages): the console printed
  `UserPromptSubmit hook [bun ".../hooks/activity.ts" start] timed out after 5s
  — output discarded`. The hook itself is cheap (~0.33s idle: bun startup
  ~0.28s, `git rev-parse` 0.04s, POST ≤0.3s), but `leader.log` shows the first
  `start` after an autostart landing 2.2s / 3.2s / 4.8s / 14.0s after the held
  drain — a `--continue` console resuming a big transcript starves every child
  process, and the 5s cap (Claude Code's own default for UserPromptSubmit is
  30s) killed the hook and discarded its signal. Every hook now has
  `timeout: 15` (the script bounds itself at git 3s + fetch 0.3s, so the cap
  only bites when the machine is starved — and then waiting beats discarding),
  and the `PreToolUse` heartbeat is `"async": true`, so Claude Code no longer
  waits ~0.3s on it before every tool call. Turn-boundary hooks (`start`,
  `idle`, `failed`, mirror) stay synchronous: their order matters (`start`
  must land before the turn's first `send_message`). Pinned by
  `test/hooks.test.ts`.
- **Leader: draining the held inbox into a fresh session now begins the turn
  properly** (`beginTurn`: clear `spokeThisTurn` + `lastMirrored`, show ⏳) —
  the same as the live inbound route and the `start` hook. `spokeThisTurn` is
  keyed by PROJECT and outlives sessions, so a project whose previous session
  ended its turn with `send_message` (buttons) and is then autostarted on held
  messages depended entirely on the `start` hook to re-arm the auto-mirror —
  exactly the hook a cold start kills. The incident survived only because the
  second drained message's hook got through; a single held message would have
  left the answer unmirrored (🟢 badge, no reply on the phone).

## 0.20.21 — 2026-10-22

- **The mirror now posts the WHOLE turn, not just its last block — multi-step
  answers no longer arrive truncated on the phone.** Live incident (`greensms_sip`):
  a turn ran text → tool → text → tool → text ("Результат теста…" → `tcpdump` →
  "Два варианта…" → capture → "Вердикт…"); the console showed all three blocks but
  Telegram got only the final one, so the substance ("what I found", "the two
  options") was silently dropped. The Stop hook took the turn's LAST assistant
  message by design, on the assumption that earlier in-turn text is throwaway
  narration ("let me check…") — false for sessions where each block between tool
  calls is real content. `finalAnswerText` now reconstructs every in-turn text
  block from the transcript (bounded at the turn's user prompt) and joins them
  with blank lines, matching the console byte-for-byte. The Stop payload's
  `last_assistant_message` is kept only to BACKFILL the final block when the JSONL
  write lags behind Stop (the race PR #6 fixed), appended only when it is not
  already the turn's last block — compared whitespace-insensitively so a
  multi-text-block final message is not duplicated. Degrades to payload-only if the
  transcript is unreadable. 298 tests.

## 0.20.20 — 2026-10-20

- **Bold/strikethrough that starts with punctuation now renders (no more literal
  `**`).** A `**#102 → …**` or `**@user**` reached Telegram as a literal `**`:
  the emphasis opener required the content to start with a letter, digit, emoji
  or quote, so a double marker before `#`, `@`, `(`, `$`, … never opened. The
  opener now splits by marker width — a SINGLE `*`/`_` keeps the strict whitelist
  (it lives in globs/paths/math: `*.log`, `2 * 3`, `a_b`, `C:\_temp_`), while a
  DOUBLE `**`/`~~` is unambiguous and opens before any non-space content except a
  slash. The slash exclusion keeps `**/dist/**` and `**/*.js` literal; `x**2`,
  `2 ** 3 ** 4` and the other code-shapes stay literal as before (guarded by the
  outer-word/whitespace rules). 293 tests.

## 0.20.19 — 2026-10-09

- **Autostart consoles no longer die with "'bun' is not recognized".** Live
  incident: a message to `telebot` autostarted a console whose telegram-topics
  MCP server failed to launch — the server starts via the bare command `bun`
  (`.mcp.json`), resolved on the console's PATH, but an autostart console
  inherits the long-lived leader's in-memory PATH, which lacked bun's dir. The
  server never connected, the channel stayed dead, and both inbound messages
  were silently lost. Same stale-PATH class the absolute `claude` path
  (`resolveClaudeBin`, 0.20.14) closed for the launch command — now closed for
  `bun` too: the spawn prepends bun's dir (and claude's) to the console's PATH
  (`set "PATH=…;%PATH%"`), via new `resolveBunDir` / `launchPathPrefix`. Falls
  back to the inherited PATH untouched when neither resolves (no regression).
  `TG_TOPICS_BUN_DIR` overrides. Applies to leader-spawned (autostart / Start
  session) consoles; manually launched sessions were never affected.

## 0.20.18 — 2026-10-09

- **Forwarded native rich messages are now readable (the content, not
  `[non-text message]`).** A rich message — anything the bot sent via
  `sendRichMessage`, e.g. a table — arrives with its content in
  `message.rich_message.blocks` (Bot API 10.2), NOT in `message.text`, so a
  forward of one reached the session as `[non-text message]` with nothing in it
  (and the model then hunted the inbox and read other topics' files). The
  handler now flattens `rich_message.blocks` to plain text when there is no
  `message.text` — headings, paragraphs, list items, table cells (pipe-joined),
  details/blockquote nesting and media captions. `richMessageToText` is pure,
  structural (walks unknown shapes, never throws) and tested; the `inbound.notext`
  diagnostic still fires only when a text-less message has no rich content
  either. The exact field was confirmed from the grammy 3.28 types, not guessed.

## 0.20.17 — 2026-10-09

- **Inbox is now isolated per topic — fixes a cross-topic file read.** Live
  incident: a forwarded rich message (a native table) reached the `compare`
  session as `[non-text message]` with no `saved:` path; its model then browsed
  the single shared inbox dir and read files belonging to OTHER topics — the
  `system` screenshot and a `health` photo (confirmed from its transcript). Two
  changes close this:
  - Attachments now download into a per-topic subdir (`inbox/<topicId>/`), so a
    session is only ever handed `saved:` paths inside its own topic's folder
    (`src/inbox.ts`, with a size-bounded, per-entry-guarded reaper that also
    cleans legacy flat files). 
  - The channel instructions now tell the model to Read ONLY the exact `saved:`
    path, never list the inbox or hunt for an attachment that has no path — no
    `saved:` means no readable file arrived, so ask the user to resend.
- **Diagnostic for text-less messages.** When a message has no text/caption and
  no recognized attachment (e.g. a forwarded rich message, whose content is not
  in `m.text`), the leader logs `inbound.notext` with the message's top-level
  field KEYS only (never values) — enough to find where the content lives next
  time without leaking it.
- **Download voice, audio, video and video notes (PR #10, devvesna).** Media
  beyond documents and photos is now fetched into the inbox with a duration
  label; a voice note arrives as the audio file for the session to transcribe.
  Each still goes through the existing bounded download (20 MB / 15 s).

## 0.20.16 — 2026-10-09

- **Inbound-loop observability so a deaf-but-looping session is diagnosable.**
  The MCP server's stderr is not persisted, so a session that keeps polling a
  leader that no longer delivers to it (and the heartbeat watchdog can't see,
  because a re-registering loop still beats) left no trace — the class behind
  several "topic went quiet" reports. The client now records registration
  transitions to `client.log`: `inbound.registered` on every (re-)registration
  (rare in steady state; a burst is the fingerprint of a flapping registration)
  and `inbound.reregister` when a poll clears the session (`poll-404` = leader
  forgot us, `poll-error` = leader unreachable). Re-register logging is throttled
  to one line per ~10 s so a sustained outage cannot spam the sink.
- **`client.log` is now size-bounded** (one-deep rotation at 1 MB, identical to
  `leader.log`) — it previously appended without limit, so the new transition
  logging could not let it grow unbounded. Purely additive: no new timers, no
  new permissions, same state dir; a logging failure still never touches the
  inbound loop. Observability only — no behavior change to registration, polling
  or delivery.

## 0.20.15 — 2026-10-08

- **Auto-mirror no longer silently drops a large final answer (PR #6, devvesna).**
  Live incident: crm and health sent a table / an analysis as plain console
  text, the turn ended, and nothing reached the topic. Cause: the `Stop` hook
  read the final answer from the transcript (JSONL), but on a large answer `Stop`
  can fire before that entry is flushed — `lastAssistantText` then returned
  empty (nothing mirrored) or an in-turn narration instead of the answer. The
  hook now prefers the Stop payload's `last_assistant_message` (built from the
  in-memory conversation, independent of the transcript write) and falls back to
  the transcript only when the field is absent, non-string or blank. Adds
  `finalAnswerText` (transcript.ts) with tests for the race, the fallback and
  trimming; the leader's `/mirror` handler is unchanged.

## 0.20.14 — 2026-09-29

- **Spawned sessions resolve `claude` to an absolute path — no longer broken by
  a stale inherited PATH.** Live incident: `/new` (and autostart) in a project
  died with `'claude' is not recognized`. Cause: Claude Code migrated from the
  npm-global install to the native installer, moving the binary to
  `~/.local/bin/claude.exe` and emptying the old npm dir. The native installer
  adds `~/.local/bin` to the *persistent* (registry) PATH, but the long-lived
  leader carries an *in-memory* PATH inherited down its spawn chain from before
  the migration — so every console it spawned pointed at the old, now-empty npm
  dir and could not find `claude`. The default launch command named `claude`
  bare, resolved via that stale PATH.
  - New `resolveClaudeBin()` finds the binary by absolute path
    (`TG_TOPICS_CLAUDE_BIN` override, then `~/.local/bin`, then npm-global) and
    rewrites the leading `claude` token of the DEFAULT command to the quoted
    absolute path, making the spawn immune to a stale or minimal PATH. A custom
    `TG_TOPICS_LAUNCH_CMD` is trusted verbatim; if no known location exists the
    bare `claude` token is kept (relies on PATH, exactly as before — no
    regression). Activates once a leader running this version takes over
    (launch a fresh `cct` from a normal terminal).

## 0.20.13 — 2026-09-28

- **Follower MCP servers no longer leak to multiple GB.** Live incident: the
  per-session bun MCP servers grew to 5 GB over days while the leader (a
  different loop) stayed ~150 MB — the leak was localized to the follower's
  inbound loop, which long-polls the leader every ~25 s (tens of thousands of
  requests over its lifetime). Two fixes:
  - Every client fetch now uses a manually-cleared timeout (`fetchT`) instead of
    `AbortSignal.timeout(ms)`, which left a live timer + signal pending until it
    fired; across the endless poll loop bun accumulated those. The timer is now
    cleared the instant the request settles.
  - The watchdog forces a GC when the heap is elevated and, if RSS still exceeds
    a high threshold afterwards (a genuine leak), restarts the process
    gracefully — autostart respawns a fresh, small server on the next message.

## 0.20.12 — 2026-09-20

- **Long reports with a table now render as a native table, not stacked cards.**
  The rich-table path was gated at the 4096 plain-message limit, so any answer
  over that fell to the classic pipeline and a wide table came out as cards
  (live: greensms_sip, a 4145-char answer). Rich messages hold far more — a live
  probe had Telegram accept 48 KB — so the cap is raised to 40 000, covering any
  real report; a genuinely oversized message still rich-fails and falls back to
  the split classic pipeline.

## 0.20.11 — 2026-09-18

- **Short turns no longer rename the topic ("CC renamed the topic…" spam).**
  The ⏳ working badge is now applied lazily: only a turn still running after
  2 minutes (`WORKING_APPLY_DELAY_MS`) renames the topic. Previously every
  turn — including quiet half-hourly `/loop` monitor ticks — flipped ⏳↔🟢,
  and Telegram posts a service message into the topic for each rename (live:
  slack topic collected "renamed" pairs every tick overnight). A short turn
  now never touches the name: its target returns to ready before the delayed
  edit fires and coalesces into a no-op. Ready/🔔/📥 transitions keep the
  600 ms debounce and re-arm a pending working hold, so a permission relay's
  🔔 never waits behind the 2-minute delay.

## 0.20.10 — 2026-09-16

- **Bold/italic around a quoted phrase renders instead of leaking `**`.** The
  emphasis-opener rule only opened on content starting with a letter, digit,
  emoji or nested marker, so `**«Доходимость»**` / `**"Report"**` — bold wrapping
  a quoted title, which the model writes constantly — stayed literal (live:
  newrelic showed raw `**` around `«…»` headings). The opener now also accepts an
  initial quote (`\p{Pi}` and straight `"'`) and the single-marker closer accepts
  a final quote (`\p{Pf}`). Brackets stay excluded, so code shapes (`**/dist`,
  `(*a)*(*b)`, `*.log`) remain literal.

## 0.20.9 — 2026-09-15

- **Telegram service messages no longer wake the session.** Pinning a message
  in a topic (and other service events — forum-topic changes, member joins,
  video-chat events) arrives on the same `message` update as user text but
  carries no prompt; the bridge was forwarding it to the session as
  `[non-text message]`, triggering a spurious turn (live: a pin in telebot).
  The message handler now drops service messages (`isServiceMessage`) before
  delivery. Genuine unhandled user media (a sticker, a voice note) still passes
  through as the `[non-text message]` placeholder. `isServiceMessage` is pure
  and tested.

## 0.20.8 — 2026-09-15

- **A stale console no longer blocks autostart forever.** The 0.20.3 dedup guard
  skipped autostart whenever ANY console was alive for the project, to avoid
  stacking a duplicate on one that was merely booting. But a deaf/wedged console
  that never recovers is also "alive", so it blocked recovery indefinitely
  (live incident: hh held a message behind an 11-day-old console that had been
  silent for 6 days). The guard now tells the two apart by the session record's
  start time: a console younger than 120 s is BOOTING (about to register) and
  still blocks the spawn; an older still-unregistered one is a ZOMBIE and is
  killed (`stopProcessTree`, logged `session.zombie.killed`) before autostart
  proceeds. `partitionConsoles` is pure and tested with the incident as a case.

## 0.20.7 — 2026-09-12

- **Native Telegram tables restored — the bug was ours, not Telegram's.** A
  direct-probe experiment (twelve `sendRichMessage` variants A–M) showed
  Telegram renders every table shape perfectly — multiple tables, wide, bold
  cells, numbered `**1.**` headings, trailing lists — with one exception: a
  table with **no blank line before it**. The model routinely writes
  `Заголовок:` immediately above `| … |`, and GFM (correctly) reads that as a
  paragraph, rendering the table as raw pipe text. Reproduced live: text K
  (glued) crooked, the same text with one inserted blank line (M) perfect. So
  0.20.6's removal is reverted and the rich-table path returns, now running the
  markdown through `normalizeTablesForRich`, which inserts the required blank
  line before and after every GFM table (idempotent; code-fenced tables left
  verbatim). Any rich failure still falls back to the grid/cards renderer.

## 0.20.6 — 2026-09-12

- **Native Telegram tables withdrawn — tables render deterministically again.**
  The 0.19.0 native-table path (`sendRichMessage`, Bot API 10.2) is removed.
  Telegram's server-side GFM parser mis-renders real reports and the failures
  were unpredictable: 0.20.5 narrowed the path to a single standalone table, but
  even that came out crooked (a lone table with bold cells and a trailing bullet
  list — screenshot). Tables now always go through our own grid/cards renderer
  (narrow → aligned monospace grid, wide → stacked cards), which is readable on
  a phone and never depends on Telegram's parser. `hasGfmTable`, `countGfmTables`
  and `richTableEligible` are removed with the path.

## 0.20.5 — 2026-09-11

- **Native tables only for the case Telegram renders reliably.** The 0.19.0
  native-table path sent any message with a GFM table to `sendRichMessage`, but
  Telegram's rich-GFM parser mis-parses real multi-block reports: a status
  message with four tables under `**1. …**`/`**2. …**` section headings came
  out as raw pipe text swallowed into an ordered list (screenshot). The rich
  path is now gated (`richTableEligible`) to a SINGLE standalone table within
  the length limit and with no ordered-list-like lines; everything else — the
  common multi-table report — falls back to our own deterministic grid/cards
  rendering (narrow → aligned grid, wide → stacked cards), which is readable and
  never depends on Telegram's parser. `countGfmTables` added; `richTableEligible`
  and both are pure + tested with the incident as a regression case.

## 0.20.4 — 2026-09-10

- **Held messages survive a leader hand-off.** Live incident: a message sent to
  a session-less topic was queued in the leader's memory, then a newer version
  stepped up (a fresh 0.20.3 autostart console triggered the hand-off) — the
  outgoing leader's memory was dropped before the message drained, and it
  vanished with no trace (the session registered to the new leader, but there
  was nothing to drain). The held-inbox is now persisted to `held.json` in the
  channel state dir (tmp+rename, owner-gated, debounced, flushed on releasing
  the port — the sent.json pattern), and a new leader restores it on startup
  with the 30-minute TTL applied. Redelivery (0.14.0) covers a message lost to
  a *session*; this covers one lost to a *leader change*. A message already
  drained to a session that then dies mid-hand-off is still the redelivery
  path's job, not this one.

## 0.20.3 — 2026-09-09

- **A reply to an auto-mirrored answer routes back to the session that wrote it**
  — no longer fanned out to every console on the topic. Reply-routing already
  worked for `send_message`-tool messages (owner-tracked), but auto-mirror
  answers went through the project-keyed `/mirror` path and were never
  attributed, so a reply to one had no owner and fanned out (live incident: two
  consoles on one project both answered every reply). The Stop hook now forwards
  the Claude conversation id, the client reports it at register, and the leader
  tracks each mirrored message to its session — a match by conversation id, or a
  lone session on the topic. Two-plus unmatched sessions stay unattributed (the
  reply fans out, exactly the prior behaviour), so nothing regresses.
- **Autostart no longer stacks a console on a living-but-silent one.** Before
  spawning a `--continue` console for a 💤 topic, the leader checks the Claude
  Code session records for a console that is still ALIVE for this project
  (registered OR deaf) and skips the spawn if one exists. This was the
  zombie-accumulation bug: each time a console went deaf (not dead) autostart
  launched another resuming the same conversation, and once the old one
  recovered BOTH answered. A deaf console is expected to self-heal now (0.20.1
  loop watchdog + 0.20.2 identity); a genuinely wedged one blocks autostart and
  is cleared with `/stop` or a manual kill.

## 0.20.2 — 2026-09-04

- **Identity resolution no longer times out on deep launch chains.** Live
  incident (CC 2.1.260): an autostarted session never registered — its inbound
  went dead (badge 💤, two queued messages expired), while its answers still
  mirrored out (the mirror path resolves the project by cwd independently). Root
  cause: the Windows ancestor walk ran a separate `Get-CimInstance -Filter
  ProcessId=$id` per level (~2.8 s each), so the 5-level autostart chain took
  ~14 s and blew past the walk's 7 s timeout; the query then fell back to the
  MCP server's parent pid alone (a `cmd` wrapper with no session record), so
  identity resolved to the config dir and the client deferred registration —
  and because the query fired only once, forever. Fixes:
  - The walk takes ONE snapshot of the process table and traverses it in memory
    — depth-independent, ~2.8 s for any chain (measured).
  - The timeout is raised 7 s → 12 s for headroom under mass-autostart load.
  - A degenerate result (only the ppid, no ancestors) or a failed snapshot now
    RETRIES (≤10 × 4 s) instead of latching, so one slow snapshot can't strand a
    session's inbound permanently.

## 0.20.1 — 2026-08-23

- **The inbound loop is supervised.** Live incident: after days of uptime a
  session's poll loop stopped silently — the leader reaped it and the topic
  went 💤 while the console, hooks and mirror all stayed alive, so the session
  answered in the console but was deaf to Telegram. The loop now stamps a
  heartbeat every iteration and the watchdog restarts it when the heartbeat is
  stale for 2 minutes (a healthy loop beats at least every ~36 s); a generation
  counter orphans a wedged instance so a late-settling await can't produce two
  loops. The session re-registers on restart and the topic wakes up on its own.
- **Client events get a persistent sink** (`client.log` in the channel state
  dir, next to leader.log): the incident was undiagnosable because the MCP
  server's stderr is not persisted anywhere — Claude Code's per-session debug
  log records tool calls, not plugin stderr. Loop stalls and crashes now leave
  a trace (`inbound.stalled` / `inbound.stopped`).

## 0.20.0 — 2026-08-20

- **A dead session can no longer eat messages it alone held.** Live incident:
  two messages queued for a topic with no session were drained into the first
  registering session; a sibling registered 0.4 s later; the first session died
  before its first poll, and the reaper dropped both messages on the
  "siblings have their own fan-out copies" assumption — but drained messages
  go to ONE session only, the sibling never had them. Sessions now track which
  messages are theirs alone (`soloMids`: drained from the held inbox, rescued,
  or moved on re-register), and every path that discards a session — the
  reaper, delivery-confirmation timeout, `/unregister` — routes those to a live
  sibling (`deliver.rescued` in leader.log) or re-holds them for the next
  session. The decision is a pure helper (`planRescue`) with the incident as a
  regression test.
- **`/unregister` no longer discards the queue at all** — a graceful shutdown
  with undrained messages (arrived after the session's last poll) rescues them
  the same way instead of deleting them with the session.
- **The reaper folds a reaped session's unconfirmed deliveries into its
  rescue** (deduped by message id), so the confirmation timer can't later
  rescue a second copy.

## 0.19.0 — 2026-08-18

- **Native Telegram tables.** A mirrored answer or session message that
  contains a GFM table is now sent via `sendRichMessage` (Bot API 10.2):
  Telegram parses the markdown server-side and renders a real table on every
  client — no more monospace grid or stacked cards for these messages. Applies
  to the auto-mirror and `send_message` (inline-keyboard options included).
  Guardrails: only messages within the classic 4096 limit take the rich path
  (rich length caps are undocumented); a table inside a code fence is someone
  showing markdown and does not trigger it; ANY rich failure falls back to the
  classic entity pipeline (`rich.sent` / `rich.fallback` in leader.log), so
  delivery never depends on the newer API. Grid/cards from 0.18.x remain as
  the fallback rendering. Verified live: server accepted a GFM table with
  bold cells and mixed content (message 3602).

## 0.18.1 — 2026-08-18

- **Grid/cards cutoff tuned — narrow tables stay grids.** 0.18.0's 40-char
  threshold flipped a 41-wide daily-stats table (one long cell) into cards even
  though the grid fit the phone fine (live complaint, before/after
  screenshots). The cutoff is now 48 — a line a few chars past the ~36-40-char
  phone viewport wraps only itself, which stays legible; cards remain for
  genuinely wide tables where most rows would wrap repeatedly. The grid also
  stopped inflating itself: the last column is no longer padded and the dashed
  rule is capped at the header line's width, so one long cell widens its own
  row instead of every line.

## 0.18.0 — 2026-08-18

- **Wide tables become stacked cards, not dash soup.** The 0.10.1 grid
  rendering assumed Telegram scrolls `pre` blocks horizontally — phone clients
  actually WRAP them, so any table wider than ~40 monospace chars arrived as an
  unreadable mess of wrapped dashes and padding (live complaint, screenshot
  from the health topic). Now only grids that fit a phone viewport
  (≤40 chars) keep the aligned monospace layout; anything wider renders as one
  block per data row — the first cell as a bold title, the remaining cells as
  `Header: cell` lines, blank line between rows. Cells go through the inline
  scanner, so `**bold**`, `` `code` `` and links inside them format for real
  instead of showing literal markers; a stray `*` still can't pair across
  cells.
- **Narrow grids unwrap paired `**…**`/`~~…~~`.** Inside a `pre` block markers
  are never parsed, so they only added noise and width. Unpaired runs
  (`**/dist` globs, `2 ** 3` operators) stay verbatim.

## 0.17.3 — 2026-08-07

- **Autostarted sessions register again** (Windows). A remote-launched console
  never registered with the bridge on a recent Claude Code: its badge stayed
  💤 and the queued message expired unanswered, even though `claude` and the
  plugin's MCP server were both alive. Root cause: the identity probe walked
  only the parent + grandparent to find the `claude` pid (whose
  `sessions/<pid>.json` carries the real project cwd), but the Start-Process
  launcher added since 0.16.1 nests the MCP server four levels below `claude`
  (`claude → cmd → bun → cmd → server.ts`). The pid was missed, identity fell
  back to the plugin cache dir, the `isRealProjectKey` guard rejected it, and
  the client deferred registration forever. The Windows probe now walks the
  full ancestor chain (`CLAUDE_CODE_SESSION_ID`, which used to paper over this,
  is no longer relied on). POSIX chains are shallow (remote launch is
  Windows-only) and unchanged.

## 0.17.2 — 2026-07-31

- **`/relink <project>`** (run inside a topic) — repoint a project at the topic
  the command is run in, persisting. Recovery for the stale-mapping case: the
  mapped topic was deleted on Telegram and a stray duplicate survives with the
  history (live incident: greensms-static mapped to a deleted `1024` while the
  user only had `693`), which silently drops messages sent to the survivor.
  Resolves the project by exact key or unique folder name; moves any live
  sessions onto the topic.
- **`/reload-map`** (any topic) — re-read `topics.json` into the running leader
  after a hand-edit, **without a restart**. Reloading by restarting the leader
  can downgrade it (an older session re-elects and grabs the port first — live
  incident, 0.17.1 → 0.16.1); `/reload-map` avoids that entirely.

## 0.17.1 — 2026-07-30

- **`/start <path>` of an already-bridged project now RESUMES** its
  conversation (`--continue`), matching the ▶️ button and autostart. Only a
  genuinely new path starts fresh. Previously the explicit-path form always
  started blank — surprising for a known project (use `/new` to force a fresh
  start).
- **A recreated topic explains itself.** When the mapped topic was deleted on
  Telegram, the plugin recreates it and repoints — it now posts a one-line
  notice in the NEW topic ("the previous topic was deleted, messages go here"),
  so the move no longer looks like a mysterious duplicate. (Old topics deleted
  on the Telegram side can't be recovered; `/list` always shows the one live
  topic per project.)

## 0.17.0 — 2026-07-23

- **Remote session lifecycle: `/stop` and `/new`** (in a project's topic).
  `/stop` ends the topic's session(s) from the phone — each session reports
  its claude process pid at registration, and the leader kills the process
  tree via a detached `taskkill` (Start-Process — survives even when the
  leader stops its own session; the fleet then re-elects, safe since 0.16.1).
  `/new` does the same and immediately launches a **fresh** session (no
  `--continue`) — the from-the-phone way to clear the context and start over.
  Registry entries are removed synchronously, so a follow-up message triggers
  a clean relaunch instead of queueing to a corpse. Pre-0.17.0 sessions report
  no pid; the reply says so instead of pretending.
- README documents both, plus the one-time Claude Code trust prompt on the
  first-ever launch of a brand-new folder.

## 0.16.1 — 2026-07-23

Three fixes from one night of live incidents:

- **Spawned consoles no longer take the control port hostage.** A directly
  spawned child inherits copies of ALL the leader's handles on Windows —
  including its LISTEN socket — so any leader death with spawned consoles
  alive left port 8787 LISTEN-ing under a dead pid: no re-election possible,
  whole bridge dead (three occurrences in one night; diagnosis: a LISTEN whose
  owning pid does not exist). Remote launch now goes through PowerShell
  `Start-Process` (ShellExecute — no handle inheritance; probed empirically:
  direct spawn = port hostage, Start-Process = port free). The working
  directory rides inside the line; `windowsVerbatimArguments` is gone from
  this path (PowerShell parses MSVCRT-style — Bun's default encoding is
  correct for it).
- **Autostart no longer duplicates a live session after a leadership change.**
  A fresh leader starts with an empty registry; a message arriving before the
  existing session re-registered (≤ ~30 s) triggered autostart and spawned a
  second console that `--continue`d the SAME conversation. Autostart is now
  deferred for a 45 s grace after `leader.up`: messages stay held, and the
  deferred spawn fires only if the topic is still session-less.
- **Deaf sessions can't lose messages silently anymore.** Delivery
  confirmation used to arm only for sessions that had never turned — so a
  session launched without the channels flag (plain `claude`) that turned from
  the console looked healthy while every routed message vanished. Confirmation
  now arms unless the project is provably mid-turn (recent hook activity +
  working badge), and the give-up notice names the flagless launch as a
  likely cause with the fix.

## 0.16.0 — 2026-07-23

- **`/list`** (any topic, incl. General) — the navigation counterpart to
  `/status`: one tappable line per bridged project with its status glyph,
  **deep-linking straight into the project's topic** (`t.me/c/…` — no
  scrolling Telegram's topic list), plus a **Launchable** section listing
  unbridged directories found under `TG_TOPICS_LAUNCH_ROOTS` (depth 1,
  dot-dirs skipped, capped at 30), each with a ready `/start <path>` command
  as a tap-to-copy code entity — so projects that merely exist on the machine
  are discoverable from the phone, not just already-bridged ones. Diagnostics
  (sessions, queues, uptime) stay in `/status`.

## 0.15.0 — 2026-07-23

Onboarding for the channels allowlist — closing the worst first-run failure
(`--channels` silently loading the plugin without the inbound half: tools
work, messages never arrive, nothing says why).

- **`/telegram-topics:allowlist`** — one-command approval: writes the
  machine-level managed settings (Windows: one UAC prompt; macOS/Linux: prints
  the exact `sudo` command on permission denied). Merge-safe — existing
  managed-settings keys and allowlist entries are preserved — and carries the
  official Telegram plugin's entry, since a custom `allowedChannelPlugins`
  REPLACES the default Anthropic allowlist. Idempotent.
- **Preflight checks the allowlist** — `/telegram-topics:configure` now
  reports NOT ALLOWLISTED with both fixes (the skill, or the development flag)
  before the user ever hits the silent failure.
- **The unconfirmed-delivery notice names the cause** — when redelivery gives
  up AND the plugin is not allowlisted, the topic notice says exactly that
  (with the fix) instead of a generic "resend the message".
- **README**: allowlist is now install step 2; a dedicated **no-admin
  alternative** section documents launching via
  `--dangerously-load-development-channels` (bypasses the allowlist; an
  interactive confirmation gates every start — unusable for hands-off
  relaunch); plus a symptom table for the three ways this bites.

## 0.14.0 — 2026-07-23

- **Delivery is confirmed, retried, and never silent.** A channel push into a
  claude that is still starting is fire-and-forget and can vanish — the
  readiness gate narrows the window but cannot close it (the MCP layer answers
  pings before the app surfaces messages). The plugin's own turn hooks are the
  app-level truth: when messages are handed to a session that has never turned
  since registering and no `/activity` follows within 45 s, the leader
  re-queues them (2 retries); if still unconfirmed it posts an honest
  "⚠️ the session has not picked the message up" notice to the topic instead
  of staying silent. Confirmation arms only for never-turned sessions, so a
  long tool-less stretch mid-turn in a mature session cannot double-deliver.
  If the holding session dies meanwhile, the messages are re-held and the
  normal no-session recovery kicks in.
- **Last-mile observability:** the leader now logs `poll.delivered` when a
  session pulls its queue — separating "gate never opened" from "pushed and
  lost client-side" in `leader.log`.

## 0.13.2 — 2026-07-23

- **A dead session no longer blocks recovery for hours.** A closed (or
  crashed) console left its registry entry behind for up to 3 h — the leader
  kept "delivering" inbound to the corpse's queue, so no autostart, no notice,
  nothing (live incident). Three layers now close this: the server sends a
  best-effort `/unregister` on graceful shutdown (topic freed instantly); the
  idle reaper treats 2 minutes without a poll as dead (was 3 h; a live
  session's background loop polls every ≤25 s, and a wedged one that wakes
  simply re-registers); and a reaped session's undelivered queue is re-held
  and the normal no-session recovery (notice / autostart) is kicked — instead
  of the messages silently vanishing — unless a live sibling session already
  got its fan-out copy.

**Heads-up (docs):** `--channels` wires a channel ONLY for plugins on the
approved-channels allowlist; anything else is silently loaded as a plain MCP
plugin — tools work, inbound never arrives. For this fork, allowlist it via
managed settings (`C:\Program Files\ClaudeCode\managed-settings.json` on
Windows — admin required): `"channelsEnabled": true` and `"allowedChannelPlugins":
[{"plugin": "telegram-topics", "marketplace": "claude-telegram-topics"}]` —
note the list REPLACES the default Anthropic allowlist, so include
`{"plugin": "telegram", "marketplace": "claude-plugins-official"}` too if you
also use the official plugin. The `--dangerously-load-development-channels`
flag bypasses the allowlist but shows a blocking confirmation on every start.

## 0.13.1 — 2026-07-23

- **Recovered messages reach the relaunched session.** The inbound loop pushed
  drained messages the moment it registered — ~2 s after spawn on a warm start
  — while claude was still booting; a channel notification is fire-and-forget
  (and per the MCP spec droppable before the client's `initialized`), so the
  message the relaunch was FOR silently vanished (the flow only ever worked on
  cold ~29 s starts). The first push is now gated on client readiness: the MCP
  handshake (`oninitialized`), then a ping round-trip proving the client's
  event loop serves — each capped so an unresponsive client can't black-hole
  inbound forever. Messages wait in the leader-side session queue meanwhile;
  registration itself is not delayed.

## 0.13.0 — 2026-07-22

- **Launched sessions no longer hang at the dev-channels warning.** The default
  launch command used `--dangerously-load-development-channels`, which shows a
  blocking "I am using this for local development" confirmation on every start
  — the last interactive gate defeating hands-off relaunch. Current Claude Code
  accepts installed plugin channels via the approved `--channels` flag (no
  gate; verified headless), so the default is now
  `claude --permission-mode auto --channels plugin:telegram-topics@claude-telegram-topics`.
  The resume `--continue` insertion recognizes both channels flags (both are
  variadic). A custom `TG_TOPICS_LAUNCH_CMD` with the dev flag keeps working —
  but on old Claude Code builds whose `--channels` rejects non-allowlisted
  plugins, set such a custom command (and expect its gate). README aliases
  updated to `--channels` too.

## 0.12.3 — 2026-07-22

- **Launched sessions no longer hang at the folder-trust prompt.** The spawn
  cwd was the topic map's *normalized* (lowercased) key, but Claude Code keys
  both its folder-trust record and its per-cwd conversation history by the
  exact path string — so the launched session treated a long-trusted project
  as a brand-new folder (interactive "do you trust this folder?" prompt, which
  defeats hands-off recovery) and `--continue` would have missed the history
  and started blank. The cwd is now canonicalized to its on-disk spelling
  (`realpathSync.native`) before spawning.

## 0.12.2 — 2026-07-22

- **Remote session launch actually launches (Windows).** The composed
  `start "tg_<name>" cmd /k claude …` line was passed through Bun.spawn's
  default Windows arg encoding, which escapes embedded quotes C-runtime-style
  (`\"`) — cmd.exe does not understand that, so `start` resolved the *program*
  to `\tg_<name>\`: a "Windows cannot find '\tg_…\'" popup, no session, and the
  queued messages expiring unanswered. The line is now passed verbatim
  (`windowsVerbatimArguments`), so the quoted window title parses as a title
  and the session launches. Affected every autostart and "▶️ Start session"
  relaunch on Windows.

## 0.12.1 — 2026-07-22

- **Resume flag no longer swallowed by the channels flag.**
  `--dangerously-load-development-channels` is variadic — it consumes every
  following token as a channel name, flag-shaped ones included. The 0.11.0
  relaunch appended `--continue` after it, so claude tried to load a channel
  called `--continue` (error popup at launch) and started WITHOUT resuming.
  `--continue` is now inserted before the variadic (appended only when the
  custom command has no such flag).

## 0.12.0 — 2026-07-22

Fixes a live outage: several concurrent sessions (plus one on another device on
the same bot token) fell into a `getUpdates` **409 thrash** — leadership hopped
between sessions every ~20 s for 15 min and inbound Telegram messages stopped
arriving. The churn also minted duplicate and junk topics.

- **409/401 back-off is now cross-process.** A token-level conflict means another
  consumer holds the token (another device, or a force-killed sibling whose
  getUpdates is still open server-side for ~50 s). The 60 s cooldown was
  per-process, so when one leader freed the port another session grabbed it and
  re-collided — a leaderless thrash that never recovered. The cooldown is now
  persisted (`poller.cooldown`) and honored by **every** local session, so the
  token gets a quiet window and the next single retry succeeds instead of
  cascading. Benign network blips stay per-process.
- **No more junk topics from unresolved identity.** Claude Code spawns plugin MCP
  servers with cwd = `~/.claude`, so a session whose identity hasn't resolved
  yet used to register that fallback path and mint a garbage topic (`~/.claude`,
  `.claude`, the plugin cache dir). Such keys are now refused at creation, not
  registered by the client, and dropped from `topics.json` on load — the map
  self-heals. (The forum topics themselves are cleaned separately.)
- **Duplicate topics under churn are deduped.** Topic creation re-reads the
  on-disk map right before creating and reuses an entry a sibling persisted since
  load; recreation adopts a sibling's fresh topic instead of minting another.
  Combined with the thrash fix, the same project no longer spawns 5–6 topics.

## 0.11.0 — 2026-07-15

- **Relaunches resume the conversation.** When a project session is brought back
  — autostart on an inbound message, or the "▶️ Start session" button — the
  launch now appends `--continue`, so the session picks up its most recent
  conversation in that directory instead of starting blank. This is the recovery
  path after a reboot or crash killed a long-running session: message the topic
  (or tap Start) and the same conversation resumes. A brand-new `/start <path>`
  still starts fresh. An operator `TG_TOPICS_LAUNCH_CMD` that already selects a
  conversation (`-c`/`--continue`/`-r`/`--resume`) is left untouched.

## 0.10.2 — 2026-07-11

- **Hookless-session warning.** Plugin hooks load at session start, so a session
  started before the auto-mirror hook existed fires no mirror — and with manual
  duplication now off, its answers would silently never reach the topic (a green
  badge and no reply). The leader now detects this: when a Telegram-routed turn
  on a project produces no hook activity within a grace window, it posts a
  one-time (per topic, hourly) notice to restart that session. Restarting loads
  the hook and enables auto-mirror. (A console-driven hookless turn is invisible
  to the leader, so restarting a pre-0.10.0 session is the real fix.)
- All plugin-emitted notices are English (a few new ones were briefly Russian).

## 0.10.1 — 2026-07-11

Auto-mirror content-hardening — an adversarial audit (10 content categories,
each run through the real formatter, 31 verified findings) closed the ways a
mirrored answer could arrive mangled, empty, or silently dropped. Because manual
duplication is now off, the mirror is the only phone copy, so these matter.

- **Failures are now visible and never truncate the answer.** A mid-stream send
  error no longer aborts the rest of the message; every non-recoverable failure
  posts a cooldown-guarded `⚠️ Answer only partially mirrored (k/N)` notice, and
  a deleted/closed topic is recreated and retried (the mirror path had no
  recovery). Rejected entities fall back to plain text. Delivery is split into a
  pure, unit-tested orchestrator (`src/mirror.ts`).
- **Tables are adapted.** GFM tables — which Telegram can't render and which used
  to arrive as a wall of pipes — become an aligned monospace grid in one `pre`
  block (columns padded, every cell preserved, `\|` handled). This also fixes a
  stray `*` in a cell italicizing across rows.
- **Code fences no longer cascade.** A stray ` ``` ` inside a fenced block used to
  re-pair with the next block and corrupt everything after it; a length-aware
  line scanner handles ` ``` `/` ```` ` fences correctly and caps the info-string.
- **Emoji/symbol-led emphasis opens** (`**✅ Done**`, `_😀 note_`, astral) instead
  of leaking literal `**`.
- **Link fixes:** URLs with a balanced paren keep their `)`
  (`…_(disambiguation)`), images `![alt](url)` drop the `!`, `<https://…>`
  autolinks drop the brackets, and an empty-bodied link shows its URL.
- **Robustness:** C0 control chars (a NUL would 400-drop the whole answer) are
  stripped; a whitespace-only render/chunk falls back instead of sending an empty
  message Telegram rejects; the inline scanner is de-quadratic'd and guards
  oversized input (a 200k `[` storm went from seconds to <1ms — it ran
  synchronously and froze the single-threaded leader); a huge answer is attached
  as a `.md` file instead of flooding the topic with pushes; a re-fired Stop
  won't double-post; and the transcript reader is bounded to the current turn so
  a tool-only/interrupted turn can't mirror the previous turn's answer.
- UNC paths (`\\server\share`) keep their doubled backslashes.

## 0.10.0 — 2026-07-11

- **Console → Telegram auto-mirror.** The turn's final answer is posted to the
  topic **verbatim from the transcript** by the `Stop` hook, instead of the model
  re-typing it with `send_message`. Re-typing drifted — dropped steps, reworded
  lines, different counts between what you saw in the console and on your phone
  (a real hazard when the two must agree, e.g. instructions or figures). The
  mirror sends the exact assistant text, rendered through the same entity
  formatter as every other message.
  - New `Stop` hook `hooks/mirror.ts` reads the transcript's last assistant
    message (`src/transcript.ts`, a pure, unit-tested extractor) and POSTs it to
    the leader's new `/mirror` endpoint. Fire-and-forget: a bounded read + one
    localhost POST, always exits 0, never delays a turn.
  - **No double-posting.** If the session already sent something itself this turn
    — a `send_message` with buttons, a file, an `edit` — the mirror stands down;
    the model's own message is authoritative. Tracked by a per-project "spoke
    this turn" flag, reset at each turn start (`UserPromptSubmit` for a console
    turn, inbound routing for a Telegram turn).
  - `UserPromptSubmit` now pings the leader with `start` (a turn boundary) rather
    than `working`; `PreToolUse` still sends `working` (the TTL heartbeat). Older
    leaders treat `start` as `working`, so the change is backward compatible.
- **Adopting it:** drop the "manually duplicate every answer" convention — let
  the hook mirror the final text and use `send_message` only for buttons, files,
  or edits. Until you do, the mirror stays dormant (the manual copy sets the
  "spoke" flag and the mirror skips), so nothing double-posts during the switch.
- `resolvePort` is now shared by both hooks (`hooks/port.ts`).

## 0.9.3 — 2026-07-10

- **Badge no longer flips to 🟢 mid-turn.** The working-state TTL was 2 minutes;
  a long turn whose final generation runs longer than that between tool calls
  (which re-arm it) expired the timer and showed a busy topic as ready before
  its reply arrived. The `Stop`/`StopFailure` hooks return the badge to idle
  reliably at turn end (now verified live from `leader.log`), so the TTL is only
  a backstop for turns that fire no terminal hook at all (Esc-interrupt, hang,
  crash) — raised to 15 minutes, so it never trips on real work while a genuine
  hang still clears within it.
- **Quieter logs**: a `TOPIC_NOT_MODIFIED` from the first badge edit after a
  leader hand-off (the topic name already carries the glyph) is treated as
  success instead of logged as `badge.fail`.
- **Activity hooks confirmed**: `leader.log` now shows `activity working/idle`
  and `badge` transitions on every turn, verifying that this Claude Code build
  honors the plugin-shipped hooks — the load-bearing assumption behind the 0.9.0
  working/idle badge and the 0.9.1 turn-failure notice.

## 0.9.2 — 2026-07-08

- **Observability for the activity signal**: the leader now logs an `activity`
  entry on every `/activity` POST and a `badge` entry each time a topic-name
  badge changes (with `badge.fail` + the error if `editForumTopic` is rejected).
  This makes it verifiable from `leader.log` whether the plugin's hooks are
  actually firing — the load-bearing assumption behind the working/idle badge
  and the turn-failure notice — and surfaces any missing-permission failures.

## 0.9.1 — 2026-07-08

- **Turn-failure notice**: when a turn aborts with an API/model error (500,
  rate_limit, overloaded, max_tokens, …), the topic gets a `⚠️` alert instead of
  silently falling back to 🟢 — so a failure that used to be invisible in
  Telegram now pings you. Detected via the `StopFailure` hook (mutually
  exclusive with `Stop`, so success vs failure is unambiguous), rate-limited to
  one notice / 20 s / topic. A user interrupt (Esc), hang, or hard crash fire no
  Claude Code hook, so those remain unsignalled (documented).
- **Docs refreshed for 0.9.x**: the status-badge legend now appears in the
  narrative and the "Why", the `/start <path>` behaviour is corrected (it was
  described as impossible), `/status` is documented as covering every project +
  legend, the typing indicator as turn-long, and the permission-relay test
  status is reconciled between sections.
- **Discovery metadata**: `author`, expanded keywords and a phone-first
  description across `plugin.json`/`package.json`; `repository`/`homepage`/`bugs`
  added to `package.json`; owner URL in `marketplace.json`. Annotated release
  tags added.

## 0.9.0 — 2026-07-08

Topic-name status badge now distinguishes **working** from **idle** — the
0.8.2 badge showed 🟢 whenever a session existed, conflating "Claude is working"
with "session sitting idle".

- **Five shape-distinct states**, visible in the topic list: ⏳ working · 🟢
  ready · 🔔 needs you (a permission prompt is waiting) · 📥 queued (messages
  held, no session) · 💤 no session. `/status` gains a legend line.
- **Working/idle via hooks** (the channel protocol carries no such signal): the
  plugin ships `hooks/hooks.json` (auto-activates when the plugin is enabled) —
  `UserPromptSubmit` + `PreToolUse` → working, `Stop` → idle. Each fires a
  fire-and-forget `POST /activity` to the leader (300 ms timeout, always exits
  0, never blocks a turn). The leader also sets working itself for Telegram
  turns, so the badge is correct even if the hook doesn't fire for
  channel-injected prompts. A 120 s working-TTL (re-armed by each `PreToolUse`
  heartbeat) means a missed `Stop` degrades to 🟢, never a stuck ⏳.
- **Shared identity** (`src/projectkey.ts` `keyFromCwd`): the hook computes the
  exact project key the leader registers (`normalizePath ∘ git-top-level`), so
  the two never diverge; a parity test pins it.
- `🔔` needs-you is derived by the leader from a pending permission relay — no
  hook needed. Precedence: attention > working > ready > queued > offline.
- Upgrading from 0.8.2 strips the old 🟢/🟡/⚪ badges before re-tagging, so names
  don't stack glyphs. Opt out entirely with `TG_TOPICS_STATUS_ICONS=0`.

## 0.8.2 — 2026-07-08

Liveness & remote-launch improvements:

- **Turn-long typing indicator**: the `typing…` action is now re-asserted every
  ~4.5 s from an inbound message until the session replies (was a single ~5 s
  blip), so the phone shows Claude is still working through the whole turn. It
  is dropped the moment output arrives.
- **Topic-name status badge**: each bridged topic is prefixed with 🟢 (live
  session) / 🟡 (messages queued, no session) / ⚪ (idle) — the only per-topic
  signal Telegram renders in the topic **list**. Updated only on a real state
  change (one `editForumTopic` per session start/stop). Opt out with
  `TG_TOPICS_STATUS_ICONS=0`.
- **`/status` covers every bridged project**, not just the live ones — the
  overview now answers "which projects are being worked on and which are idle".
- **Launch a brand-new project from Telegram**: `/start <path>` bridges and
  launches a directory that isn't in `topics.json` yet. Gated by
  `TG_TOPICS_LAUNCH_ROOTS` (semicolon-separated trusted roots); **default-deny**
  and `..`-traversal-proof, because launching an arbitrary path named in a chat
  message is remote code-exec. Bare `/start` still shows the picker of already
  bridged projects.

## 0.8.1 — 2026-07-08

Formatting fidelity (second fuzz pass on the entity converter):

- **Windows paths survive verbatim**: `C:\Users\_naive_\App_Data` no longer
  loses its backslash — `\_` is treated as a literal path, not a markdown
  escape, and a `_` opens emphasis only after a real boundary (start,
  whitespace, opening bracket/quote), never after `\` or a word char.
- **Non-ASCII fenced languages**: a Cyrillic/CJK info-string (any non-ASCII) now
  fences instead of leaking backtick markers.
- **Stacked delimiters nest fully**: `**_bold italic_**` and
  `~~**_all three_**~~` emit the full set of overlapping entities with no
  leftover `*`/`_`/`~` in the text.

## 0.8.0 — 2026-07-08

Features:

- **Formatting via explicit entities** (no more `parse_mode`): snake_case and
  file_names stay literal (`aaa_bbb_ccc` no longer renders with an italic
  middle), malformed markup degrades to plain text instead of a Telegram 400,
  and messages over 4096 chars split automatically at line boundaries.
- **Flood-control handling**: 429 `retry_after` and transient 5xx/network
  failures are retried with bounded backoff inside the API layer.
- **Liveness**: `/status` answered by the leader itself; a *typing…* indicator
  acknowledges routed inbound; a `📴 No active session` notice appears when a
  topic has no session.
- **Remote session launch** (Windows): `/start` lists bridged projects as
  buttons; the 📴 notice carries a ▶️ Start-session button;
  `TG_TOPICS_AUTOSTART=1` launches automatically. Launch command configurable
  via `TG_TOPICS_LAUNCH_CMD`; restricted to projects already in `topics.json`
  and allowlisted users.
- **Queued inbound**: messages to a session-less project are held (20 msgs /
  30 min) and delivered to the next session that registers, instead of being
  silently lost.
- **react** now works on the user's recent messages too (the "seen 👍" ack).
- **edit_message** keeps formatting, re-attaches unanswered choice buttons and
  treats "not modified" as success.

Fixes (from the 2026-07-08 audit):

- Inbound loop survives a failed first registration (retry with backoff) —
  previously one setup hiccup left inbound dead while outbound worked.
- Allowlist is re-read on a 15 s TTL: revocations apply to the live leader.
- Permission decisions survive session re-registration; a decision that cannot
  be delivered answers "Session is gone" instead of a false "✅ Allowed".
- Re-election cooldown after poller death (60 s on 409/401) kills the
  elect→die churn; topic recreate no longer drops the mapping before the new
  topic exists, and failed creates cool down 30 s (no more createForumTopic
  storms).
- Lost leader election now verifies the port holder is a real leader and names
  a port conflict (`TG_TOPICS_PORT`) instead of failing cryptically.
- Version hand-off: `bot.stop()` is raced against a 5 s deadline so a wedged
  getUpdates cannot hold the port hostage.
- Preflight moved into `scripts/preflight.ts`: CRLF-proof, distinguishes
  "group unreachable" from "not a forum", and detects a foreign poller (409).
- Hermetic test preload (`bunfig.toml`) — the suite can no longer touch a live
  channel; sent.json ownership gate now has a behavioral pin; package.json ↔
  plugin.json version parity is pinned by a test.

Docs: launch command corrected (the dev-channels flag replaces `--channels`;
option ordering), always-on-bridge behavior documented, Troubleshooting and
Uninstall sections, state-file reference (inbox 24 h retention, 20 MB cap),
env-precedence, official-plugin disable guidance, honest Limitations.

Hardening from the pre-release adversarial review of this diff:

- Formatting: whitespace-flanked `*`/`_` stay literal (`2 * 3 * 4`, `*.log`),
  the entity cap is applied per split message (long link lists keep their
  URLs), same-line triple-backticks no longer swallow their token, an empty
  fenced block never produces an empty send, `/edit` splits oversized text and
  falls back to unformatted, hard splits never sever a surrogate pair, and an
  escaped marker no longer leaks a backslash.
- A solo session recovers from poller death: the leader-election latch is
  cleared when registration fails at the connection level, so re-election runs
  again after the cooldown instead of leaving inbound permanently dead.
- Permission decisions resolve by the tapped message id, never a bare
  requestId scan that could approve a same-id call in another project.
- `/status` and `/start` use their handler's result, so a message merely
  starting with those words falls through to normal delivery.
- Remote launch quotes the window title — `start "…"` can no longer execute a
  file planted in the project directory (the old unquoted form both broke
  launch and was a code-exec risk).
- `probeLeader` treats a non-JSON 200 as a foreign server (named port error),
  the allowlist keeps its last list if the `.env` goes missing (no fail-open),
  and preflight's `getUpdates` probe no longer discards a queued message.

## 0.7.1 — 2026-07-07

- Control API responses send `connection: close`: a demoted leader can no
  longer serve a pooled long-poll forever (inbound black hole after a
  hand-off with no successor); leader death now surfaces within one poll
  cycle.

## 0.7.0 — 2026-07-07

- Survive `/reload-plugins`: layered teardown (stdin/transport/watchdog),
  pid-chain session identity, persisted routing state (`sent.json`),
  two-phase leader stop.

## 0.6.0 — 2026-07-07

- Version handshake: a session running newer code takes leadership over
  gracefully; `/health` reports version and pid.

## 0.5.x — 2026-07-07

- Leader diagnostics log; long-poll idle-timeout fix (re-registration storm);
  session identity from Claude Code's session records; choice-button UX.

## 0.1.0 – 0.4.0 — 2026-07-07

- Initial fork: leader/follower architecture, project→topic map, channel
  capability (inbound `<channel>` tags), choice buttons, permission relay,
  path-normalized project identity, `bun test` suite.
