// Per-console turn state behind the auto-mirror.
//
// A console that sent something to the topic itself this turn (a message with
// buttons, a file, an edit) has "spoken": its Stop mirror stands down, so the
// turn is not posted twice. The flag used to be kept per PROJECT. Live
// incident, two consoles on one topic: one sent an interim message by hand,
// seven seconds later the other finished its turn — and the leader dropped
// that console's answer as already spoken (`mirror … skipped: true`). The
// answer stayed in the terminal and nothing said so.
//
// State is kept per console now. A turn start clears one console's state when
// the caller can name it and the whole project's otherwise: clearing too much
// can at worst post a turn twice, clearing too little would lose an answer.
//
// `who` is whatever the caller uses to tell consoles apart — the leader passes
// a registered session id, or a conversation-id key for a mirror it cannot
// attribute. Pure: no clock, no I/O.

type State = { spoke: boolean; last?: string };

export type TurnLedger = {
  /** `who` sent something to the topic itself this turn. */
  spoke(project: string, who: string): void;
  /** Did `who` speak this turn? */
  hasSpoken(project: string, who: string): boolean;
  /**
   * Record `text` as `who`'s mirror. False when it repeats the last one `who`
   * mirrored this turn — a re-fired Stop, or a hook retrying a request the
   * leader did receive.
   */
  mirrored(project: string, who: string, text: string): boolean;
  /** A turn starts — for `who`, or (omitted) for every console of the project. */
  turnStarted(project: string, who?: string): void;
  /** `prev` re-registered as `next`: its state follows it. */
  moved(prev: string, next: string): void;
  /** `who` is gone for good. */
  gone(who: string): void;
};

export function createTurnLedger(): TurnLedger {
  const byProject = new Map<string, Map<string, State>>();

  const state = (project: string, who: string): State => {
    let consoles = byProject.get(project);
    if (!consoles) byProject.set(project, (consoles = new Map()));
    let st = consoles.get(who);
    if (!st) consoles.set(who, (st = { spoke: false }));
    return st;
  };

  return {
    spoke(project, who) {
      state(project, who).spoke = true;
    },
    hasSpoken(project, who) {
      return byProject.get(project)?.get(who)?.spoke === true;
    },
    mirrored(project, who, text) {
      const st = state(project, who);
      if (st.last === text) return false;
      st.last = text;
      return true;
    },
    turnStarted(project, who) {
      if (who === undefined) {
        byProject.delete(project);
        return;
      }
      const consoles = byProject.get(project);
      if (!consoles) return;
      consoles.delete(who);
      if (consoles.size === 0) byProject.delete(project);
    },
    moved(prev, next) {
      if (prev === next) return;
      for (const consoles of byProject.values()) {
        const from = consoles.get(prev);
        if (!from) continue;
        consoles.delete(prev);
        const to = consoles.get(next);
        consoles.set(
          next,
          to ? { spoke: to.spoke || from.spoke, last: to.last ?? from.last } : from,
        );
      }
    },
    gone(who) {
      for (const [project, consoles] of byProject) {
        consoles.delete(who);
        if (consoles.size === 0) byProject.delete(project);
      }
    },
  };
}
