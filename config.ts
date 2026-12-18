// Command-line flags, where the bot keeps its files, and config.json (written by the Setup page).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { clockMinutes, parseGoals, type Goal } from "./planner";

const argv = process.argv.slice(2);
const valueOf = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
export const args = {
  dry: argv.includes("--dry"), // one read-only pass: print what it would register
  once: argv.includes("--once"), // one real pass
  now: argv.includes("--now"), // ignore startAt
  noOpen: argv.includes("--no-open"), // don't open the dashboard in the default browser
  reg: argv.includes("--reg") ? { adds: (valueOf("--reg") ?? "").split(",").filter(Boolean), drops: (argv[argv.indexOf("--reg") + 2] ?? "").split(",").filter(Boolean) } : null,
};
// The long-running watcher (dashboard, keep-awake), as opposed to the one-shot developer modes.
export const SERVICE = !args.dry && !args.once && !args.reg;

export const IS_WIN = process.platform === "win32";
// A `bun build --compile` executable (what people download), as opposed to `bun bot.ts`.
export const COMPILED = !/^bun(\.exe)?$/i.test(basename(process.execPath));

function appDataDir() {
  if (IS_WIN) return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "AggieRegBot");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "AggieRegBot");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "aggie-reg-bot");
}
export const CONFIG_PATH = resolve(valueOf("--config") ?? join(appDataDir(), "config.json"));
// config.json, bot.log and the sign-in browser profile live together, outside wherever the program was downloaded.
export const DATA_DIR = dirname(CONFIG_PATH);
mkdirSync(DATA_DIR, { recursive: true });

export class ConfigError extends Error {}
const bad = (msg: string): never => { throw new ConfigError(msg); };

export type RawConfig = {
  school: string; term: string; startAt: string | null; pollSec: number; bufferMin: number; earlyBefore: string;
  ntfyTopic: string; excludeCrns: string[]; dropOnMaxHoursError: string[]; goals: unknown[];
  browser: string; cdpPort: number; dashboardPort: number;
};
export const DEFAULTS: RawConfig = {
  school: "tamu", term: "", startAt: null, pollSec: 10, bufferMin: 10, earlyBefore: "09:00",
  ntfyTopic: "", excludeCrns: [], dropOnMaxHoursError: [], goals: [],
  browser: "", cdpPort: 9335, dashboardPort: 8390,
};
export type Settings = { raw: RawConfig; start: number; early: number; goals: Goal[]; ready: boolean };

const crnList = (v: unknown, what: string) => {
  if (v == null) return [];
  if (!Array.isArray(v)) return bad(`${what} must be a list of CRNs`);
  return v.map(x => (/^\d{4,6}$/.test(String(x).trim()) ? String(x).trim() : bad(`${what}: "${x}" is not a CRN`)));
};
const int = (v: unknown, what: string, min: number, max: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : bad(`${what} must be a whole number from ${min} to ${max}`);

// Fills defaults and checks every field; throws ConfigError with a message meant for the Setup page.
export function validate(input: unknown): Settings {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("config must be a JSON object");
  const c = { ...DEFAULTS, ...(input as Partial<RawConfig>) };
  const raw: RawConfig = {
    school: /^[a-z0-9-]+$/.test(String(c.school)) ? String(c.school) : bad(`school "${c.school}" must be a collegescheduler.com subdomain like "tamu"`),
    term: String(c.term ?? "").trim(),
    startAt: c.startAt ? String(c.startAt) : null,
    pollSec: int(c.pollSec, "Seconds between checks", 3, 600),
    bufferMin: int(c.bufferMin, "Minutes between classes", 0, 60),
    earlyBefore: String(c.earlyBefore),
    ntfyTopic: /^[A-Za-z0-9_-]{0,64}$/.test(String(c.ntfyTopic ?? "")) ? String(c.ntfyTopic ?? "") : bad("Phone alert topic may only use letters, digits, - and _ (up to 64)"),
    excludeCrns: crnList(c.excludeCrns, "Skipped sections"),
    dropOnMaxHoursError: crnList(c.dropOnMaxHoursError, "Classes to drop at the hour limit"),
    goals: Array.isArray(c.goals) ? c.goals : bad("goals must be a list"),
    browser: String(c.browser ?? ""),
    cdpPort: int(c.cdpPort, "cdpPort", 1024, 65535),
    dashboardPort: int(c.dashboardPort, "dashboardPort", 1024, 65535),
  };
  const start = raw.startAt ? new Date(raw.startAt).getTime() : 0;
  if (Number.isNaN(start)) bad(`Registration time "${raw.startAt}" is not a date`);
  const goals = parseGoals(raw.goals, bad);
  return { raw, start, early: clockMinutes(raw.earlyBefore, bad), goals, ready: !!raw.term && goals.length > 0 };
}

// The live settings; other modules read this binding, save() replaces it.
export let settings: Settings = validate({});
export let configError = "";
export let configVersion = 0;

if (existsSync(CONFIG_PATH)) {
  try { settings = validate(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))); }
  catch (e) { configError = `${CONFIG_PATH} couldn't be read (${e instanceof Error ? e.message : e}). Open Setup and save again.`; }
}

export function save(input: unknown): Settings {
  const s = validate(input);
  writeFileSync(CONFIG_PATH + ".tmp", JSON.stringify(s.raw, null, 2) + "\n");
  renameSync(CONFIG_PATH + ".tmp", CONFIG_PATH);
  settings = s;
  configError = "";
  configVersion++;
  return s;
}
export const setConfigError = (msg: string) => { configError = msg; };
