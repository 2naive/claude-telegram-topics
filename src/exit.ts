// End a session the way its user would: by typing `/exit` into its console
// (remote /stop, /new, /fin).
//
// Killing the claude process tree (spawn.ts stopProcessTree) skips everything
// Claude Code does on the way out — the transcript flush, SessionEnd hooks, the
// orderly shutdown of its MCP servers (ours unregisters from the leader and, if
// it IS the leader, stops its Telegram long-poll instead of leaving a ghost).
// Claude Code offers no remote "quit", and a console Ctrl+C written into its
// input is ignored (probed live on 2.1.353: six of them, no reaction), so a
// short PowerShell helper attaches to the session's console and writes the
// keystrokes a person would:
//   Esc      — interrupts a running turn / dismisses a dialog;
//   Ctrl+U   — clears whatever sits in the prompt;
//   /exit ⏎  — Claude Code's own quit command.
// It then waits for the process to end and retries a couple of times (a turn
// that was just interrupted may need a moment to return to the prompt).
//
// A console the leader launched itself is `cmd /k title tg_… & claude …`: after
// claude exits the tab would stay open on a cmd prompt, so for exactly that
// parent the helper also types `exit`. A console the user opened (any other
// shell) is left alone — it is their shell.
//
// The helper prints one `RESULT <ok|fail> <detail>` line. When the soft exit
// fails, stopSession falls back to the kill so /stop still stops.

import { log } from "./log.ts";
import { parseFocusOutput } from "./focus.ts";
import { stopProcessTree } from "./spawn.ts";

export function buildExitPs(pid: number): string {
  const target = Math.floor(pid);
  return `$ErrorActionPreference = 'Stop'
try {
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class TgExit {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string n, uint acc, uint share, IntPtr sa, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll")] static extern short VkKeyScanW(char c);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
  [StructLayout(LayoutKind.Explicit, CharSet=CharSet.Unicode)] struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType; [FieldOffset(4)] public int bKeyDown; [FieldOffset(8)] public ushort wRepeatCount;
    [FieldOffset(10)] public ushort wVirtualKeyCode; [FieldOffset(12)] public ushort wVirtualScanCode; [FieldOffset(14)] public char UnicodeChar; [FieldOffset(16)] public uint dwControlKeyState; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] r, uint n, out uint written);
  // One key press (down + up) written into the attached console's input.
  public static bool Key(ushort vk, char ch, uint ctl) {
    IntPtr h = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) return false;
    var r = new INPUT_RECORD[2];
    for (int i = 0; i < 2; i++) { r[i].EventType = 1; r[i].bKeyDown = i == 0 ? 1 : 0; r[i].wRepeatCount = 1; r[i].wVirtualKeyCode = vk; r[i].wVirtualScanCode = (ushort)MapVirtualKeyW(vk, 0); r[i].UnicodeChar = ch; r[i].dwControlKeyState = ctl; }
    uint w; bool ok = WriteConsoleInputW(h, r, 2, out w); CloseHandle(h); return ok;
  }
  public static void Type(string s) {
    foreach (char c in s) { short k = VkKeyScanW(c); Key((ushort)(k == -1 ? 0 : (k & 0xff)), c, 0); System.Threading.Thread.Sleep(15); }
  }
}
'@
$target = ${target}
function Alive($id) { [bool](Get-Process -Id $id -ErrorAction SilentlyContinue) }
if (-not (Alive $target)) { 'RESULT ok gone'; exit }
$shell = 0
$ci = Get-CimInstance Win32_Process -Filter "ProcessId=$target"
if ($ci) {
  $par = Get-CimInstance Win32_Process -Filter "ProcessId=$($ci.ParentProcessId)"
  if ($par -and $par.Name -eq 'cmd.exe' -and $par.CreationDate -le $ci.CreationDate -and $par.CommandLine -match '/k .*\\btitle tg_') { $shell = [int]$par.ProcessId }
}
[TgExit]::FreeConsole() | Out-Null
if (-not [TgExit]::AttachConsole($target)) { 'RESULT fail attach ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error(); exit }
$tries = 0
try {
  while ($tries -lt 3 -and (Alive $target)) {
    $tries++
    [TgExit]::Key(0x1B, [char]27, 0) | Out-Null
    Start-Sleep -Milliseconds 700
    [TgExit]::Key(0x55, [char]21, 8) | Out-Null
    Start-Sleep -Milliseconds 150
    [TgExit]::Type('/exit')
    Start-Sleep -Milliseconds 300
    [TgExit]::Key(0x0D, [char]13, 0) | Out-Null
    $waited = 0
    while ($waited -lt 6000 -and (Alive $target)) { Start-Sleep -Milliseconds 200; $waited += 200 }
  }
  if (Alive $target) { 'RESULT fail still-alive tries=' + $tries; exit }
  $tab = 'kept'
  if ($shell -ne 0 -and (Alive $shell)) {
    Start-Sleep -Milliseconds 400
    [TgExit]::Type('exit')
    [TgExit]::Key(0x0D, [char]13, 0) | Out-Null
    $tab = 'closed'
  }
  'RESULT ok exited tries=' + $tries + ' shell=' + $tab
} finally {
  [TgExit]::FreeConsole() | Out-Null
}
} catch { 'RESULT fail error ' + ($_.Exception.Message -replace '\\s+', ' ') }
`;
}

export type ExitResult = { ok: boolean; detail: string };

const EXIT_TIMEOUT_MS = 45_000;

/** Ask claude process `pid` to quit through its own console. Never throws. */
export async function softExit(pid: number): Promise<ExitResult> {
  if (process.platform !== "win32") return { ok: false, detail: "not-windows" };
  try {
    // -EncodedCommand (UTF-16LE base64): the script carries quotes and a
    // here-string that Windows command-line quoting would mangle. Hidden: the
    // helper's own console must not flash, and it leaves it at once anyway.
    const encoded = Buffer.from(buildExitPs(pid), "utf16le").toString("base64");
    const proc = Bun.spawn(
      ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true },
    );
    const timer = setTimeout(() => proc.kill(), EXIT_TIMEOUT_MS);
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    clearTimeout(timer);
    const r = parseFocusOutput(out);
    log("session.exit", { pid, ok: r.ok, detail: r.detail });
    return r;
  } catch (e) {
    log("session.exit.fail", { pid, error: String(e) });
    return { ok: false, detail: "spawn-failed" };
  }
}

/** How a session ended: on its own, by the fallback kill, or not at all. */
export type StopOutcome = "soft" | "forced" | "failed";

/**
 * The outcome for a soft-exit result, given the kill fallback. Pure — the
 * policy is "never leave /stop without a stop": anything but a clean exit
 * falls back to the process-tree kill.
 */
export function stopOutcome(soft: ExitResult, kill: () => boolean): StopOutcome {
  if (soft.ok) return "soft";
  return kill() ? "forced" : "failed";
}

/** End a session: soft exit first, the process-tree kill when that fails. */
export async function stopSession(pid: number): Promise<StopOutcome> {
  const soft = await softExit(pid);
  return stopOutcome(soft, () => stopProcessTree(pid));
}
