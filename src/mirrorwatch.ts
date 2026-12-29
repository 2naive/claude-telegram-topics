// Notices a Telegram-driven turn whose answer never reached the leader.
//
// When a turn ends the Stop hook posts two requests: `/activity idle` and
// `/mirror` with the answer. Live incident: the idle arrived, the mirror never
// did — its request died on the way and the hook dropped it without a retry or
// a log line (see hooks/post.ts). The topic showed 🟢 and no answer; the answer
// sat in the console and nothing said so.
//
// The leader cannot recover the text, but it can say that it is missing. A
// Telegram message routed to a project means its turn owes the topic an
// answer. When the turn ends and neither a mirror post nor a message the
// session sent itself has arrived within the grace period, `onMissing` fires.
// The grace period must outlast the mirror hook's own retries.
//
// Deliberately coarse, keyed by project like the hooks' signals: a message
// that arrives mid-turn is settled by that turn's mirror, so a loss on the
// turn that actually answers it goes unnoticed. Timer-only, like activity.ts:
// no wall clock.

type TimerHandle = unknown;

export type MirrorWatchOptions = {
  graceMs: number;
  /** The turn ended and its answer is still missing after the grace period. */
  onMissing: (project: string) => void;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (h: TimerHandle) => void;
};

export type MirrorWatch = {
  /** A Telegram message was routed to the project: its turn owes an answer. */
  expect(project: string): void;
  /** The answer arrived: a mirror post, or the session sent something itself. */
  answered(project: string): void;
  /** The turn ended (the Stop hook's `idle`). */
  turnEnded(project: string): void;
  /** Cancel every pending check (leader shutdown). */
  dispose(): void;
};

export function createMirrorWatch(opts: MirrorWatchOptions): MirrorWatch {
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number): TimerHandle => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer =
    opts.clearTimer ??
    ((h: TimerHandle): void => clearTimeout(h as ReturnType<typeof setTimeout>));
  const owed = new Set<string>();
  const timers = new Map<string, TimerHandle>();
  // Projects that got another message while a check was already pending: that
  // check reports the ended turn, and the new message still owes its answer.
  const renewed = new Set<string>();

  return {
    expect(project) {
      owed.add(project);
      if (timers.has(project)) renewed.add(project);
    },
    answered(project) {
      owed.delete(project);
      renewed.delete(project);
      const pending = timers.get(project);
      if (pending !== undefined) {
        clearTimer(pending);
        timers.delete(project);
      }
    },
    turnEnded(project) {
      if (!owed.has(project) || timers.has(project)) return;
      const handle: TimerHandle = setTimer(() => {
        if (timers.get(project) !== handle) return; // answered meanwhile
        timers.delete(project);
        if (!renewed.delete(project)) owed.delete(project);
        opts.onMissing(project);
      }, opts.graceMs);
      timers.set(project, handle);
    },
    dispose() {
      for (const t of timers.values()) clearTimer(t);
      timers.clear();
      owed.clear();
      renewed.clear();
    },
  };
}
