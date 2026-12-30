// The payload Claude Code writes to a hook's stdin.

/**
 * Reads stdin to its end. With `timeoutMs`, gives up after that long and
 * returns what has arrived — for a hook that can do its job without the
 * payload and must not hang on a stdin that never closes.
 */
export async function readStdin(timeoutMs?: number): Promise<string> {
  const chunks: Buffer[] = [];
  const all = (async (): Promise<void> => {
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  })();
  if (timeoutMs === undefined) {
    await all;
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([all, gaveUp]).catch(() => {});
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The Claude conversation id (`session_id`) of a hook payload, if it has one. */
export function sessionIdOf(raw: string): string | undefined {
  try {
    const id = (JSON.parse(raw) as { session_id?: unknown } | null)?.session_id;
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined; // no payload, or a truncated one
  }
}
