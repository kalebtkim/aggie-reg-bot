// OS-specific bits: staying awake, the console window, opening links, desktop notifications, finding a browser.
import { $ } from "bun";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync } from "node:fs";
import { COMPILED, IS_WIN } from "./config";

function loadKernel32() {
  if (!IS_WIN) return null;
  try {
    return dlopen("kernel32.dll", {
      SetThreadExecutionState: { args: [FFIType.u32], returns: FFIType.u32 },
      GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
      GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    }).symbols;
  } catch {
    return null;
  }
}
const kernel32 = loadKernel32();

// Windows console: a click inside the window starts "Select" mode, which freezes the program until a key is
// pressed. Turn that off, and name the window so it isn't closed by accident.
export function prepareConsole() {
  if (!IS_WIN) return;
  process.title = "Aggie Reg Bot - keep this window open";
  if (!kernel32) return;
  try {
    const handle = kernel32.GetStdHandle(-10); // STD_INPUT_HANDLE
    const mode = new Uint32Array(1);
    if (handle && kernel32.GetConsoleMode(handle, ptr(mode))) kernel32.SetConsoleMode(handle, (mode[0] & ~0x0040) | 0x0080); // -QUICK_EDIT, +EXTENDED_FLAGS
  } catch {}
}

// Hold off sleep while the bot runs. No OS stops a laptop from sleeping when its lid closes.
export function keepAwake() {
  const pid = String(process.pid);
  const quiet: { stdio: ["ignore", "ignore", "ignore"] } = { stdio: ["ignore", "ignore", "ignore"] };
  if (IS_WIN) {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED on this (the main) thread lasts until the process exits.
    if (kernel32 && kernel32.SetThreadExecutionState(0x80000001) !== 0) return;
    const ps = `$t = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);' -Name P -Namespace W -PassThru; [void]$t::SetThreadExecutionState(0x80000001); Wait-Process -Id ${pid}`;
    Bun.spawn(["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], quiet).unref();
  } else if (process.platform === "darwin") Bun.spawn(["caffeinate", "-ims", "-w", pid], quiet).unref();
  else if (Bun.which("systemd-inhibit"))
    Bun.spawn(["systemd-inhibit", "--what=sleep:idle", "--who=Aggie reg bot", "--why=Watching for open seats", "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"], quiet).unref();
}

export function openUrl(url: string) {
  const quiet: { stdio: ["ignore", "ignore", "ignore"] } = { stdio: ["ignore", "ignore", "ignore"] };
  try {
    if (IS_WIN) Bun.spawn(["rundll32", "url.dll,FileProtocolHandler", url], quiet).unref();
    else if (process.platform === "darwin") Bun.spawn(["open", url], quiet).unref();
    else if (Bun.which("xdg-open")) Bun.spawn(["xdg-open", url], quiet).unref();
  } catch {}
}

export async function desktopNotify(title: string, body: string, urgent: boolean) {
  if (process.platform === "linux" && Bun.which("notify-send")) await $`notify-send -u ${urgent ? "critical" : "normal"} ${title} ${body}`.quiet().nothrow();
  else if (process.platform === "darwin") await $`osascript -e ${`display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`}`.quiet().nothrow();
  // Windows: the dashboard tab shows pop-ups and plays a sound (see dashboard.html).
}

// When the program was double-clicked on Windows, its window closes the moment it exits: keep it open so
// the message can be read.
export function holdWindowOpen() {
  if (IS_WIN && COMPILED) prompt("\nPress Enter to close this window.");
}

// A Chromium-based browser: Edge ships with every Windows 10/11 install.
export function findBrowser(configured: string): string | null {
  if (configured) return existsSync(configured) || Bun.which(configured) ? configured : null;
  const env = process.env;
  if (IS_WIN) {
    const roots = [env["PROGRAMFILES(X86)"], env.PROGRAMFILES, env.LOCALAPPDATA, "C:\\Program Files (x86)", "C:\\Program Files"].filter(Boolean);
    const rel = ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"];
    return rel.flatMap(r => roots.map(root => `${root}\\${r}`)).find(p => existsSync(p)) ?? null;
  }
  if (process.platform === "darwin")
    return ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"].map(a => `/Applications/${a}.app/Contents/MacOS/${a}`).find(p => existsSync(p)) ?? null;
  for (const n of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave", "brave-browser", "helium"]) {
    const p = Bun.which(n);
    if (p) return p;
  }
  return null;
}
