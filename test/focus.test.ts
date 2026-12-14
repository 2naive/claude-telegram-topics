import { describe, expect, test } from "bun:test";
import { buildFocusPs, parseFocusOutput } from "../src/focus.ts";

describe("focus helper", () => {
  test("the script targets the given pid as an integer", () => {
    const ps = buildFocusPs(12345.7);
    expect(ps).toContain("AttachConsole(12345)");
    expect(ps).not.toContain("12345.7");
  });

  test("the script restores the title and frees the console in a finally block", () => {
    const ps = buildFocusPs(1);
    const fin = ps.indexOf("} finally {");
    expect(fin).toBeGreaterThan(0);
    expect(ps.indexOf("SetConsoleTitleW($old)", fin)).toBeGreaterThan(fin);
    expect(ps.indexOf("FreeConsole()", fin)).toBeGreaterThan(fin);
  });

  test("the marker is re-applied on every probe (a busy claude animates its title)", () => {
    const ps = buildFocusPs(1);
    const loop = ps.indexOf("while ($tries");
    expect(ps.indexOf("SetConsoleTitleW($marker)", loop)).toBeGreaterThan(loop);
  });

  test("the marker is held for the whole search and released before the title is restored", () => {
    // Listing two dozen tabs takes 550-700 ms; a marker set once per probe was
    // overwritten by a busy claude before the search reached its tab.
    const ps = buildFocusPs(1);
    const hold = ps.indexOf("[TgFocus]::Hold($marker)");
    const loop = ps.indexOf("while ($tries");
    const fin = ps.indexOf("} finally {");
    const release = ps.indexOf("[TgFocus]::Release()", fin);
    expect(hold).toBeGreaterThan(0);
    expect(hold).toBeLessThan(loop);
    expect(release).toBeGreaterThan(fin);
    expect(release).toBeLessThan(ps.indexOf("SetConsoleTitleW($old)", fin));
  });

  test("the here-string survives UTF-16LE base64 encoding round-trip", () => {
    const ps = buildFocusPs(42);
    const back = Buffer.from(Buffer.from(ps, "utf16le").toString("base64"), "base64").toString("utf16le");
    expect(back).toBe(ps);
    expect(ps).toMatch(/Add-Type @'\n[\s\S]*\n'@\n/);
  });

  test("never issues SW_SHOW / SW_SHOWNORMAL (a hidden-spawned helper would hide the window)", () => {
    const ps = buildFocusPs(1);
    const cmds = [...ps.matchAll(/ShowWindow\(\s*\w+\s*,\s*(\d+)\s*\)/g)].map((m) => Number(m[1]));
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) expect([4, 9]).toContain(c);
    expect(ps).toContain("if (!IsWindowVisible(h)) ShowWindow(h, 4);");
  });

  test("parse: ok and fail results", () => {
    expect(parseFocusOutput("noise\r\nRESULT ok terminal front tries=1\r\n")).toEqual({
      ok: true,
      detail: "terminal front tries=1",
    });
    expect(parseFocusOutput("RESULT fail tab-not-found")).toEqual({ ok: false, detail: "tab-not-found" });
  });

  test("parse: missing or malformed result is a failure", () => {
    expect(parseFocusOutput("")).toEqual({ ok: false, detail: "no-result" });
    expect(parseFocusOutput("RESULT maybe")).toEqual({ ok: false, detail: "no-result" });
  });

  test("parse: the last result line wins", () => {
    expect(parseFocusOutput("RESULT fail x\nRESULT ok console front").ok).toBe(true);
  });
});
