import { describe, expect, test } from "bun:test";
import { buildExitPs, stopOutcome } from "../src/exit.ts";

describe("soft exit helper", () => {
  test("the script targets the given pid as an integer", () => {
    const ps = buildExitPs(12345.7);
    expect(ps).toContain("$target = 12345\n");
    expect(ps).not.toContain("12345.7");
  });

  test("it types what a person would: Esc, Ctrl+U, /exit, Enter — in that order", () => {
    const ps = buildExitPs(1);
    const loop = ps.indexOf("while ($tries -lt 3");
    const esc = ps.indexOf("Key(0x1B, [char]27, 0)", loop);
    const clear = ps.indexOf("Key(0x55, [char]21, 8)", loop);
    const cmd = ps.indexOf("Type('/exit')", loop);
    const enter = ps.indexOf("Key(0x0D, [char]13, 0)", loop);
    expect(loop).toBeGreaterThan(0);
    expect(esc).toBeGreaterThan(loop);
    expect(clear).toBeGreaterThan(esc);
    expect(cmd).toBeGreaterThan(clear);
    expect(enter).toBeGreaterThan(cmd);
  });

  test("it never sends a console Ctrl+C (ignored by Claude Code, and a real one would hit every process on the console)", () => {
    const ps = buildExitPs(1);
    expect(ps).not.toContain("GenerateConsoleCtrlEvent");
    expect(ps).not.toContain("[char]3,");
  });

  test("the shell is closed only when it is the cmd the leader launched, and only after claude is gone", () => {
    const ps = buildExitPs(1);
    expect(ps).toContain("$par.Name -eq 'cmd.exe'");
    expect(ps).toContain("-match '/k .*\\btitle tg_'");
    const gone = ps.indexOf("if (Alive $target) { 'RESULT fail still-alive");
    const shellExit = ps.indexOf("Type('exit')");
    expect(gone).toBeGreaterThan(0);
    expect(shellExit).toBeGreaterThan(gone);
    expect(ps.lastIndexOf("$shell -ne 0", shellExit)).toBeGreaterThan(gone);
  });

  test("the console is released in a finally block", () => {
    const ps = buildExitPs(1);
    const fin = ps.indexOf("} finally {");
    expect(fin).toBeGreaterThan(0);
    expect(ps.indexOf("FreeConsole()", fin)).toBeGreaterThan(fin);
  });

  test("the here-string survives UTF-16LE base64 encoding round-trip", () => {
    const ps = buildExitPs(42);
    const back = Buffer.from(Buffer.from(ps, "utf16le").toString("base64"), "base64").toString("utf16le");
    expect(back).toBe(ps);
    expect(ps).toContain("\n'@\n");
  });
});

describe("stopOutcome", () => {
  test("a clean exit needs no kill", () => {
    let killed = false;
    expect(stopOutcome({ ok: true, detail: "exited tries=1" }, () => (killed = true))).toBe("soft");
    expect(killed).toBe(false);
  });

  test("a failed soft exit falls back to the kill", () => {
    expect(stopOutcome({ ok: false, detail: "still-alive tries=3" }, () => true)).toBe("forced");
    expect(stopOutcome({ ok: false, detail: "attach 5" }, () => false)).toBe("failed");
  });
});
