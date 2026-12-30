// The start hook names its console by the `session_id` of its stdin payload.
// Anything unreadable must come out as "no id" — the leader then starts the
// turn for the whole project, as it did before the hook sent one.
import { describe, expect, test } from "bun:test";
import { sessionIdOf } from "../hooks/stdin.ts";

describe("sessionIdOf", () => {
  test("reads the conversation id of a hook payload", () => {
    const raw = JSON.stringify({ session_id: "  cb8620a3-5fad  ", prompt: "hi" });
    expect(sessionIdOf(raw)).toBe("cb8620a3-5fad");
  });

  test("no payload, a truncated one, or a non-object gives no id", () => {
    expect(sessionIdOf("")).toBeUndefined();
    expect(sessionIdOf('{"session_id":"abc')).toBeUndefined();
    expect(sessionIdOf("null")).toBeUndefined();
    expect(sessionIdOf("42")).toBeUndefined();
  });

  test("a missing, empty or non-string id gives no id", () => {
    expect(sessionIdOf("{}")).toBeUndefined();
    expect(sessionIdOf('{"session_id":"   "}')).toBeUndefined();
    expect(sessionIdOf('{"session_id":7}')).toBeUndefined();
  });
});
