// Per-project working/idle state with a one-shot expiry backstop.
//
// "working" is fed by the activity hook (UserPromptSubmit / PreToolUse) and by
// the leader for Telegram turns; "idle" by the Stop / StopFailure hooks. Every
// "working" re-arms an expiry timer: if no terminal hook and no further
// heartbeat arrives within the TTL (Esc-interrupt, hang, crash, a lost hook
// request), the state falls back to idle so the badge stops claiming ⏳.
//
// The expiry timer is the ONLY clock. An earlier version also stored a
// wall-clock deadline (Date.now() + TTL) and re-checked it when the timer
// fired, with 500 ms of slack. Live: Windows stepped the system time back by
// 1040 ms (time sync) while two timers were armed — both fired on schedule,
// both found the wall-clock deadline "not reached yet", did nothing, and being
// one-shot never ran again: two topics showed ⏳ for hours. Timers run on a
// monotonic clock, so a fired timer is itself the proof the TTL elapsed.

export type ActivityState = "working" | "idle";

type TimerHandle = unknown;

export type ActivityTrackerOptions = {
  ttlMs: number;
  /** Called after every state write (including a re-armed "working"). */
  onChange: (project: string) => void;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (h: TimerHandle) => void;
};

export type ActivityTracker = {
  set(project: string, state: ActivityState): void;
  isWorking(project: string): boolean;
  /** Cancel every pending expiry (leader shutdown). */
  dispose(): void;
};

export function createActivityTracker(opts: ActivityTrackerOptions): ActivityTracker {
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
  const state = new Map<string, ActivityState>();
  const timers = new Map<string, TimerHandle>();

  return {
    set(project, next) {
      const pending = timers.get(project);
      if (pending !== undefined) {
        clearTimer(pending);
        timers.delete(project);
      }
      state.set(project, next);
      if (next === "working") {
        const handle: TimerHandle = setTimer(() => {
          // Still ours? A later set() cleared and replaced this timer.
          if (timers.get(project) !== handle) return;
          timers.delete(project);
          state.set(project, "idle");
          opts.onChange(project);
        }, opts.ttlMs);
        timers.set(project, handle);
      }
      opts.onChange(project);
    },
    isWorking(project) {
      return state.get(project) === "working";
    },
    dispose() {
      for (const h of timers.values()) clearTimer(h);
      timers.clear();
    },
  };
}
