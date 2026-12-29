// The hooks retry a refused connection only where the channel is set up: with
// no token and no channel .env no leader can exist, and each refused connect
// costs ~2 s on Windows.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelConfigured } from "../hooks/port.ts";

const KEYS = ["TG_TOPICS_STATE_DIR", "TELEGRAM_BOT_TOKEN"] as const;
let saved: Record<string, string | undefined> = {};
let dir = "";

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "tgt-port-"));
  process.env.TG_TOPICS_STATE_DIR = dir;
  delete process.env.TELEGRAM_BOT_TOKEN;
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("channelConfigured", () => {
  test("no token and no channel .env: not set up", () => {
    expect(channelConfigured()).toBe(false);
  });

  test("a channel .env means it is set up", () => {
    writeFileSync(join(dir, ".env"), "TELEGRAM_GROUP_CHAT_ID=-100\n");
    expect(channelConfigured()).toBe(true);
  });

  test("a token in the environment means it is set up", () => {
    process.env.TELEGRAM_BOT_TOKEN = "x";
    expect(channelConfigured()).toBe(true);
  });
});
