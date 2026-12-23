import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTurnTail } from "../src/transcripttail.ts";
import { holdsTurnStart, turnInboundIds, turnTextBlocks } from "../src/transcript.ts";

const user = (text: string): string =>
  JSON.stringify({ type: "user", message: { role: "user", content: text } });
const toolResult = (text: string): string =>
  JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", content: text }] },
  });
const assistant = (text: string): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });

const dir = mkdtempSync(join(tmpdir(), "tg-topics-tail-"));
let n = 0;
function file(lines: string[]): string {
  const p = join(dir, `t${n++}.jsonl`);
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

describe("holdsTurnStart", () => {
  test("true only when a real user prompt is present", () => {
    expect(holdsTurnStart([user("hi"), assistant("a")].join("\n"))).toBe(true);
    expect(holdsTurnStart([toolResult("x"), assistant("a")].join("\n"))).toBe(false);
    expect(holdsTurnStart("")).toBe(false);
    expect(holdsTurnStart('{"type":"user","message":{"content":"cut')).toBe(false);
  });
});

describe("readTurnTail (bounded read of a transcript's end)", () => {
  test("a small file is returned whole", () => {
    const lines = [user("q"), assistant("answer")];
    expect(readTurnTail(file(lines))).toBe(lines.join("\n") + "\n");
  });

  test("a long history is not read: the tail holds exactly the current turn", () => {
    const history: string[] = [];
    for (let i = 0; i < 400; i++) history.push(user(`old ${i}`), assistant("old answer ".repeat(40)));
    const turn = [
      user('<channel message_id="777">now</channel>'),
      assistant("first"),
      toolResult("out"),
      assistant("second"),
    ];
    const tail = readTurnTail(file([...history, ...turn]), 512);
    expect(tail.length).toBeLessThan(history.join("\n").length);
    expect(turnTextBlocks(tail)).toEqual(["first", "second"]);
    expect(turnInboundIds(tail)).toEqual([777]);
  });

  test("the window widens past a huge mid-turn tool result", () => {
    const turn = [user("q"), assistant("before"), toolResult("x".repeat(200_000)), assistant("after")];
    const tail = readTurnTail(file([user("old"), assistant("old answer"), ...turn]), 256);
    expect(turnTextBlocks(tail)).toEqual(["before", "after"]);
  });

  test("at the cap the turn is cut short, never extended into the previous one", () => {
    const turn = [user("q"), assistant("before"), toolResult("x".repeat(50_000)), assistant("after")];
    const tail = readTurnTail(file([user("old"), assistant("old answer"), ...turn]), 256, 1024);
    expect(turnTextBlocks(tail)).toEqual(["after"]);
  });

  test("multi-byte text survives a window that starts mid-character", () => {
    const lines = [user("старый вопрос ".repeat(50)), assistant("старый"), user("вопрос"), assistant("ответ — да")];
    for (const start of [61, 62, 63, 64]) {
      expect(turnTextBlocks(readTurnTail(file(lines), start))).toEqual(["ответ — да"]);
    }
  });

  test("a missing file throws (the hook then falls back to the payload)", () => {
    expect(() => readTurnTail(join(dir, "absent.jsonl"))).toThrow();
  });
});
