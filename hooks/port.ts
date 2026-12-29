// The control port the telegram-topics leader listens on — env wins, else the
// channel .env (a custom port may live only there), else the 8787 default.
// Mirrors config.ts precedence without importing it (config.ts has load-time
// side effects unwanted in a per-tool hook). Shared by the activity and mirror
// hooks.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function resolveStateDir(): string {
  return (
    process.env.TG_TOPICS_STATE_DIR?.trim() ||
    join(
      process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"),
      "channels",
      "telegram-topics",
    )
  );
}

export function resolvePort(): number {
  const fromEnv = process.env.TG_TOPICS_PORT?.trim();
  if (fromEnv) return Number(fromEnv) || 8787;
  try {
    const env = readFileSync(join(resolveStateDir(), ".env"), "utf8");
    const m = env.match(/^\s*TG_TOPICS_PORT\s*=\s*(\d+)/m);
    if (m) return Number(m[1]) || 8787;
  } catch {
    // no .env — fall through to the default
  }
  return 8787;
}

// Whether the channel is set up on this machine — a token in the environment or
// a channel .env. Without either no leader can exist, so a refused connection
// is final and not worth a retry (on Windows each refused connect costs ~2 s).
// With either, a refused connection may be transient (see post.ts) and the
// hooks insist.
export function channelConfigured(): boolean {
  if (process.env.TELEGRAM_BOT_TOKEN?.trim()) return true;
  try {
    return existsSync(join(resolveStateDir(), ".env"));
  } catch {
    return false;
  }
}
