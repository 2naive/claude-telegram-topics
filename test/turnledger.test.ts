// One console's own message must not stand down another console's mirror.
// Live incident, two consoles on one topic: console A sent an interim message
// by hand, console B ended its turn seven seconds later, and the leader
// dropped B's answer as "already spoken" — the flag was kept per project.
import { describe, expect, test } from "bun:test";
import { createTurnLedger } from "../src/turnledger.ts";

describe("turn ledger: who spoke this turn", () => {
  test("a console that spoke stands its own mirror down", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    expect(t.hasSpoken("p", "a")).toBe(true);
  });

  test("the incident: another console's message does not stand a mirror down", () => {
    const t = createTurnLedger();
    t.turnStarted("p", "b"); // B starts its turn
    t.spoke("p", "a"); // A sends an interim message by hand
    expect(t.hasSpoken("p", "b")).toBe(false); // B's answer is mirrored
    expect(t.hasSpoken("p", "a")).toBe(true); // A's own mirror still stands down
  });

  test("the same console id on another project is another console", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    expect(t.hasSpoken("q", "a")).toBe(false);
  });

  test("a console's turn start clears only that console", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    t.spoke("p", "b");
    t.turnStarted("p", "b");
    expect(t.hasSpoken("p", "b")).toBe(false);
    expect(t.hasSpoken("p", "a")).toBe(true);
  });

  test("a turn start that names no console clears the whole project", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    t.spoke("p", "b");
    t.spoke("q", "c");
    t.turnStarted("p");
    expect(t.hasSpoken("p", "a")).toBe(false);
    expect(t.hasSpoken("p", "b")).toBe(false);
    expect(t.hasSpoken("q", "c")).toBe(true);
  });

  test("a re-registered console keeps what it said this turn", () => {
    const t = createTurnLedger();
    t.spoke("p", "old");
    t.moved("old", "new");
    expect(t.hasSpoken("p", "new")).toBe(true);
    expect(t.hasSpoken("p", "old")).toBe(false);
  });

  test("re-registering onto an id that already has state merges the two", () => {
    const t = createTurnLedger();
    t.spoke("p", "old");
    expect(t.mirrored("p", "new", "text")).toBe(true);
    t.moved("old", "new");
    expect(t.hasSpoken("p", "new")).toBe(true);
    expect(t.mirrored("p", "new", "text")).toBe(false);
  });

  test("moving a console onto itself or from nowhere changes nothing", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    t.moved("a", "a");
    t.moved("ghost", "b");
    expect(t.hasSpoken("p", "a")).toBe(true);
    expect(t.hasSpoken("p", "b")).toBe(false);
  });

  test("a console that is gone leaves nothing behind", () => {
    const t = createTurnLedger();
    t.spoke("p", "a");
    t.spoke("p", "b");
    t.gone("a");
    expect(t.hasSpoken("p", "a")).toBe(false);
    expect(t.hasSpoken("p", "b")).toBe(true);
  });
});

describe("turn ledger: repeated mirror text", () => {
  test("the same text from the same console in one turn is a repeat", () => {
    const t = createTurnLedger();
    expect(t.mirrored("p", "a", "answer")).toBe(true);
    expect(t.mirrored("p", "a", "answer")).toBe(false);
    expect(t.mirrored("p", "a", "another")).toBe(true);
  });

  test("another console mirroring in between does not hide a repeat", () => {
    const t = createTurnLedger();
    expect(t.mirrored("p", "a", "answer A")).toBe(true);
    expect(t.mirrored("p", "b", "answer B")).toBe(true);
    expect(t.mirrored("p", "a", "answer A")).toBe(false);
  });

  test("two consoles may give the same text", () => {
    const t = createTurnLedger();
    expect(t.mirrored("p", "a", "done")).toBe(true);
    expect(t.mirrored("p", "b", "done")).toBe(true);
  });

  test("a new turn may repeat the previous answer", () => {
    const t = createTurnLedger();
    expect(t.mirrored("p", "a", "done")).toBe(true);
    t.turnStarted("p", "a");
    expect(t.mirrored("p", "a", "done")).toBe(true);
    t.turnStarted("p");
    expect(t.mirrored("p", "a", "done")).toBe(true);
  });

  test("mirroring does not count as speaking", () => {
    const t = createTurnLedger();
    t.mirrored("p", "a", "answer");
    expect(t.hasSpoken("p", "a")).toBe(false);
  });

  test("a re-registered console's repeat is still a repeat", () => {
    const t = createTurnLedger();
    t.mirrored("p", "old", "answer");
    t.moved("old", "new");
    expect(t.mirrored("p", "new", "answer")).toBe(false);
  });
});
