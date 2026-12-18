import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config";

export const LOG_PATH = join(DATA_DIR, "bot.log");
// Keep one previous log; the dashboard reads the current one whole every few seconds.
try { if (statSync(LOG_PATH).size > 2_000_000) renameSync(LOG_PATH, LOG_PATH + ".old"); } catch {}

export function log(...a: unknown[]) {
  const line = `[${new Date().toLocaleTimeString("en-US", { hour12: false })}] ${a.map(x => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
  console.log(line);
  try { appendFileSync(LOG_PATH, line + "\n"); } catch {}
}
