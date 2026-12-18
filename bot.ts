// Aggie Reg Bot: watches seats in Aggie Schedule Builder and, when an open section beats what you have, sends the
// same add/drop request as Schedule Builder's Register button. Set up and watched from a local web page.
// Developer modes: bun bot.ts [--config path] [--dry | --once | --reg ADD1,ADD2 [DROP1,DROP2]] [--now] [--no-open]
import dashboardImport from "./dashboard.html" with { type: "text" };
import setupImport from "./setup.html" with { type: "text" };
import { args, CONFIG_PATH, configError, configVersion, ConfigError, DATA_DIR, save, SERVICE, setConfigError, settings, validate } from "./config";
import { log, LOG_PATH } from "./log";
import { desktopNotify, holdWindowOpen, keepAwake, openUrl, prepareConsole } from "./platform";
import { brief, courseKey, courseKeys, createPlanner, type Plan, type Sec, type Step } from "./planner";
import { BrowserUnreachableError, browserUp, courseSections, currentSchedule, errText, fetchTerms, liveSections, NoBrowserError, register, resetConnection, showBrowser, type RegResponse, type Term } from "./site";

const sleep = Bun.sleep;
const APP = "aggie-reg-bot";
// `with { type: "text" }` makes these strings (embedded in the compiled program); bun-types types every .html import as an HTMLBundle.
const dashboardHtml = dashboardImport as unknown as string;
const setupHtml = setupImport as unknown as string;

function fail(msg: string): never {
  console.error(`\n${msg}`);
  holdWindowOpen();
  process.exit(1);
}
// A stray error must never take the watcher down in the middle of registration: log it and keep going.
process.on("uncaughtException", e => log("UNEXPECTED", String(e?.stack ?? e)));
process.on("unhandledRejection", e => log("UNEXPECTED", String(e instanceof Error ? e.stack : e)));

// ---------- state shown on the dashboard ----------
type Attempt = { at: string; why: string; adds: string[]; drops: string[]; ok: boolean; result: string };
type Alert = { id: number; at: string; title: string; body: string; urgent: boolean };
const status: Record<string, unknown> & { attempts: Attempt[]; alerts: Alert[]; session?: { ok: boolean; at: string; error?: string } } = {
  pid: process.pid, startedAt: new Date().toISOString(), phase: "starting", attempts: [], alerts: [],
};
const setStatus = (patch: Record<string, unknown>) => Object.assign(status, patch, { updatedAt: new Date().toISOString() });
let paused = false;
let terms: Term[] | null = null; // set once signed in
let termCode = "";

let alertId = 0;
async function notify(title: string, body: string, urgent = false) {
  log("NOTIFY", title, body);
  status.alerts = [{ id: ++alertId, at: new Date().toISOString(), title, body, urgent }, ...status.alerts].slice(0, 20);
  await desktopNotify(title, body, urgent);
  const topic = settings.raw.ntfyTopic;
  if (!topic) return;
  // JSON publish: HTTP headers can't carry non-ASCII (e.g. the ✅ in titles), the JSON body can.
  const msg = { topic, title, message: body, priority: urgent ? 5 : 3, tags: [urgent ? "rotating_light" : "mortar_board"] };
  const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify(msg), headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000) })
    .catch((e: unknown) => e);
  if (!(r instanceof Response) || !r.ok) log("phone alert failed:", r instanceof Response ? `${r.status} ${await r.text()}` : String(r));
}
let lastLoginAlert = 0;
async function loginAlert(e: unknown) {
  if (!/AUTH\?/.test(String(e)) || Date.now() - lastLoginAlert < 15 * 60000) return;
  lastLoginAlert = Date.now();
  await notify("Reg bot: SIGN IN NEEDED", "Your TAMU sign-in expired. Sign in again (NetID + Duo) in the bot's browser window.", true);
}

// ---------- planning ----------
const blocked = new Set<string>(); // sections the server refused for reasons retrying won't fix
const failedAt = new Map<string, number>(); // a failing step backs off 2 min so a hard error isn't hammered
const announced = new Set<string>();
let plannerVersion = -1;
let planner = createPlanner({ goals: [], bufferMin: 0, earlyBefore: 0, allowed: () => true });
function currentPlanner() {
  if (plannerVersion !== configVersion) {
    const exclude = new Set(settings.raw.excludeCrns);
    planner = createPlanner({ goals: settings.goals, bufferMin: settings.raw.bufferMin, earlyBefore: settings.early, allowed: crn => !exclude.has(crn) && !blocked.has(crn) });
    plannerVersion = configVersion;
    failedAt.clear();
    announced.clear();
  }
  return planner;
}
// Every course the planner reads: goal courses and their labs.
const watchedCourses = () => [...new Set(settings.goals.flatMap(g => [...g.keys, ...g.coreq]))];
const stepKey = (s: Step) => `${s.adds.join(",")}|${s.drops.join(",")}`;
const PERMANENT = /restriction|prerequisite|corequisite|classification|major|college|level|degree|program|campus|cohort/i;

async function preview() {
  const cur = await currentSchedule();
  const live = await liveSections(watchedCourses());
  const p = currentPlanner();
  const plan: Plan | null = p.plan(cur, live);
  setStatus({ session: { ok: true, at: new Date().toISOString() }, ...p.snapshot(cur, live, plan) });
  return { cur, plan };
}

// One check: re-plan from your live schedule and send at most one request. Returns true to check again at once
// (after a registration, or while the time ticket is about to open).
async function cycle(): Promise<boolean> {
  const { cur, plan } = await preview();
  setStatus({ phase: "polling", lastPollAt: new Date().toISOString() });
  if (args.dry) log("enrolled:", cur.map(s => `${courseKey(s)}-${s.sec} (${s.instr || "TBA"})`).join(", ") || "nothing");
  if (!plan) { if (args.dry || args.once) log("nothing to do: no open section beats your schedule"); return false; }
  const ready = plan.steps.find(s => Date.now() - (failedAt.get(stepKey(s)) ?? 0) >= 120000);
  if (!ready) {
    setStatus({ backoffUntil: new Date(Math.min(...plan.steps.map(s => (failedAt.get(stepKey(s)) ?? 0) + 120000))).toISOString() });
    return false;
  }
  return attempt(ready, cur);
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Plain-words order of a step's requests, for alerts.
const stepOrder = (p: Step) => {
  const later = p.drops.filter(c => !p.dropFirst.includes(c));
  return p.dropFirst.length
    ? `drop ${p.dropFirst.join(",")} first (same class time), then add ${p.adds.join(",")}${later.length ? ` drop ${later.join(",")}` : ""}; re-adds ${p.dropFirst.join(",")} if the add fails`
    : `add ${p.adds.join(",")} drop ${p.drops.join(",") || "-"}`;
};

async function attempt(p: Step, cur: Sec[]): Promise<boolean> {
  const key = stepKey(p);
  log("PLAN", p.why, "adds", p.adds, "drops", p.drops, ...(p.dropFirst.length ? ["dropping first", p.dropFirst] : []));
  if (args.dry) return false;
  const quiet = announced.has(key);
  announced.add(key);
  if (!quiet) await notify("Reg bot: trying", `${p.why}\n${stepOrder(p)}`);
  // The adds plus the drops that can ride along conditionally; on an hours-limit error, retry once with the extra drops from Setup.
  const send = async (drops: string[]) => {
    const first = await register(termCode, p.adds, drops);
    const extra = /hour/i.test(errText(first)) ? settings.raw.dropOnMaxHoursError.filter(c => cur.some(s => s.crn === c) && !p.drops.includes(c)) : [];
    if (!extra.length) return first;
    log("hour-limit error; retrying with extra drops", extra);
    return register(termCode, p.adds, [...drops, ...extra]);
  };
  let res: RegResponse;
  let dropped: string[] = [];
  if (p.dropFirst.length) {
    // TAMU checks time conflicts before it applies conditional drops, so "add B, drop A" always fails with
    // "Time conflict with CRN A" when B meets when A does. Drop A on its own first; if the add then fails, A is re-added below.
    res = await register(termCode, [], p.dropFirst);
    const confirmed = p.dropFirst.every(c => res.regNumberResponses?.some(x => String(x.regNumber) === c && x.deleted));
    const mid = confirmed ? [] : await currentSchedule();
    dropped = p.dropFirst.filter(c => !mid.some(s => s.crn === c));
    // A thrown add must still reach the re-add below, or the dropped class stays dropped.
    if (dropped.length === p.dropFirst.length) res = await send(p.drops.filter(c => !dropped.includes(c))).catch((e): RegResponse => ({ error: `add request failed: ${errMsg(e)}` }));
    else log("drop-first did not drop", p.dropFirst.filter(c => !dropped.includes(c)), "; not adding");
  } else res = await send(p.drops);
  await sleep(1500);
  let after = await currentSchedule();
  const got = p.adds.filter(c => after.some(s => s.crn === c));
  for (const x of res.regNumberResponses ?? []) {
    const crn = String(x.regNumber);
    const msgs = (x.sectionMessages ?? []).map(m => m.message).join("; ");
    if (p.adds.includes(crn) && !got.includes(crn) && PERMANENT.test(msgs)) { blocked.add(crn); log("BLOCKED", crn, msgs); }
  }
  const ok = got.length === p.adds.length;
  let result = ok ? "registered" : errText(res).slice(0, 600);
  if (!ok && dropped.length) {
    // Undo the switch: drop any add that went through on its own (a lecture without its lab), then re-add what was dropped.
    const undo = (adds: string[], drops: string[]) => register(termCode, adds, drops).then(errText, errMsg);
    if (got.length) log("RESTORE drop partial adds", await undo([], got));
    log("RESTORE re-add", await undo(dropped, []));
    await sleep(1500);
    after = await currentSchedule();
    const lost = dropped.filter(c => !after.some(s => s.crn === c));
    result += lost.length ? `\nCOULD NOT RE-ADD ${lost.join(",")}: register for it in Schedule Builder` : `\nre-added ${dropped.join(",")}; your schedule is unchanged`;
    if (lost.length) await notify("Reg bot: LOST A CLASS ⚠️", `${p.why}\nDropped ${lost.join(",")} to make room, the add failed, and re-adding ${lost.join(",")} failed too. Register for it in Schedule Builder now.`, true);
  }
  status.attempts = [{ at: new Date().toISOString(), why: p.why, adds: p.adds, drops: p.drops, ok, result }, ...status.attempts].slice(0, 25);
  setStatus({ schedule: after.map(brief), backoffUntil: null });
  if (ok) {
    failedAt.delete(key);
    await notify("Reg bot: REGISTERED ✅", `${p.why}\nNow enrolled: ${after.map(s => `${s.subj}${s.crs}-${s.sec}`).join(", ")}`, true);
    return true;
  }
  // Before your time ticket opens the server rejects everything: retry at once for the first 2 minutes after the
  // start time, then like any other failure.
  const ticketClosed = /Time Ticket/i.test(errText(res));
  const nearStart = settings.start && Math.abs(Date.now() - settings.start) < 120000;
  if (!ticketClosed || !nearStart) failedAt.set(key, Date.now());
  if (!quiet) await notify("Reg bot: attempt failed", `${p.why}\n${result}`, true);
  return ticketClosed && !!nearStart;
}

// ---------- sign-in ----------
let lastSignInError = "";
// One sign-in try; on failure the dashboard shows why and the caller tries again.
async function trySignIn(): Promise<boolean> {
  try {
    terms = await fetchTerms();
    setStatus({ session: { ok: true, at: new Date().toISOString() }, lastError: null });
    log("signed in to Schedule Builder");
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const browserProblem = e instanceof NoBrowserError || e instanceof BrowserUnreachableError;
    if (msg !== lastSignInError) { log(browserProblem ? "ERROR" : "waiting for sign-in:", msg); lastSignInError = msg; }
    setStatus({ phase: "login", session: { ok: false, at: new Date().toISOString(), error: msg }, lastError: browserProblem ? { at: new Date().toISOString(), message: msg } : null });
    if (e instanceof NoBrowserError && !SERVICE) fail(msg);
    if (browserProblem || /cdp/i.test(msg)) resetConnection();
    return false;
  }
}
const termCodeFor = (term: string) => terms?.find(t => t.id === term || t.title === term)?.code ?? "";

// ---------- local web server: dashboard + setup ----------
const json = (body: unknown, status = 200) => Response.json(body, { status });
async function readBody(req: Request): Promise<unknown> {
  try { return await req.json(); } catch { throw new ConfigError("The page sent something that isn't JSON. Reload it and try again."); }
}

// Checks a config from the Setup page against Schedule Builder (term offered, every course has sections), then saves it.
async function saveConfig(body: unknown) {
  const s = validate(body);
  if (terms && s.raw.term) {
    if (!termCodeFor(s.raw.term)) throw new ConfigError(`TAMU doesn't offer the term "${s.raw.term}". Pick one from the list.`);
    for (const c of [...new Set(s.goals.flatMap(g => [...g.keys, ...g.coreq]))]) {
      const secs = await courseSections(c, s.raw.term).catch(() => [] as Sec[]);
      if (!secs.length) throw new ConfigError(`${c} has no sections in ${s.raw.term}. Check the course number.`);
    }
  }
  save(body);
  log(`setup saved: ${s.raw.term || "(no term)"} · ${s.goals.map(g => g.name).join(", ") || "no classes"} · ${s.raw.startAt ? `starts ${new Date(s.start).toLocaleString()}` : "starts right away"}`);
}

async function lookupCourse(term: string, course: string) {
  const keys = courseKeys(course, "Course", m => { throw new ConfigError(m); });
  if (!keys.length) throw new ConfigError('Type a course like "CHEM 107".');
  const lists = await Promise.all(keys.map(k => courseSections(k, term)));
  const sections = lists.flat();
  if (!sections.length) throw new ConfigError(`${keys.join(" / ")} has no sections in ${term}.`);
  const byInstr = new Map<string, { name: string; sections: number; open: number }>();
  for (const s of sections) for (const name of s.instr ? s.instr.split("; ") : [""]) {
    const v = byInstr.get(name) ?? { name, sections: 0, open: 0 };
    v.sections++; v.open += s.open;
    byInstr.set(name, v);
  }
  return { keys, sections: sections.map(s => ({ ...brief(s), honors: s.honors })), instructors: [...byInstr.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

async function handle(req: Request, port: number): Promise<Response> {
  const url = new URL(req.url);
  // Only this computer's browser, by name: blocks DNS-rebinding pages from reaching the API.
  const host = req.headers.get("host");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return new Response("forbidden", { status: 403 });
  const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  if (url.pathname === "/") return html(dashboardHtml);
  if (url.pathname === "/setup") return html(setupHtml);
  try {
    if (req.method === "GET") {
      switch (url.pathname) {
        case "/api/state": {
          const r = settings.raw;
          return json({
            app: APP, now: new Date().toISOString(), paused, browser: await browserUp(), signedIn: !!terms, configured: settings.ready, configError, dataDir: DATA_DIR, status,
            config: { term: r.term, startAt: r.startAt, pollSec: r.pollSec, ntfyTopic: r.ntfyTopic, dropOnMaxHoursError: r.dropOnMaxHoursError, watching: settings.goals.map(g => g.name) },
          });
        }
        case "/api/log": {
          const f = Bun.file(LOG_PATH);
          const n = Math.min(2000, Number(url.searchParams.get("n")) || 300);
          return json((await f.exists()) ? (await f.text()).trimEnd().split("\n").slice(-n) : []);
        }
        case "/api/config":
          return json({ config: settings.raw, terms, configError });
        case "/api/schedule": {
          if (!terms) return json({ error: "Sign in first." }, 409);
          return json((await currentSchedule(url.searchParams.get("term") || settings.raw.term)).map(brief));
        }
        case "/api/course": {
          if (!terms) return json({ error: "Sign in first." }, 409);
          return json(await lookupCourse(url.searchParams.get("term") || settings.raw.term, url.searchParams.get("course") ?? ""));
        }
      }
      return new Response("not found", { status: 404 });
    }
    // The custom header forces a CORS preflight, so other websites can't POST here.
    if (req.method !== "POST" || req.headers.get("X-Dashboard") !== "1") return new Response("not found", { status: 404 });
    switch (url.pathname) {
      case "/api/pause":
      case "/api/resume":
        paused = url.pathname === "/api/pause";
        log(paused ? "paused from the dashboard" : "resumed from the dashboard");
        return json({ ok: true, paused });
      case "/api/config":
        await saveConfig(await readBody(req));
        return json({ ok: true });
      case "/api/show-browser":
        await showBrowser();
        return json({ ok: true });
      case "/api/test-alert": {
        const body = await readBody(req);
        const topic = body && typeof body === "object" && "topic" in body ? String(body.topic) : "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw new ConfigError("Enter a topic first.");
        const r = await fetch("https://ntfy.sh/", { method: "POST", signal: AbortSignal.timeout(10000), headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ topic, title: "Aggie Reg Bot", message: "Test alert: your phone alerts work.", tags: ["mortar_board"] }) });
        if (!r.ok) throw new Error(`ntfy.sh answered ${r.status}`);
        return json({ ok: true });
      }
    }
    return new Response("not found", { status: 404 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return json({ error: e instanceof ConfigError ? msg : /AUTH\?/.test(msg) ? "Not signed in to TAMU. Sign in in the bot's browser window, then try again." : msg }, e instanceof ConfigError ? 400 : 500);
  }
}

// Starts the dashboard on the first free port from dashboardPort. Returns null when the bot is already running.
async function startServer(): Promise<string | null> {
  const base = settings.raw.dashboardPort;
  for (let port = base; port < base + 10; port++) {
    const url = `http://127.0.0.1:${port}`;
    const other = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(1500) }).then(r => r.json() as Promise<{ app?: string }>, () => null).catch(() => null);
    if (other?.app === APP) { if (!args.noOpen) openUrl(url); return null; }
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch: req => handle(req, port), idleTimeout: 120 });
      return url;
    } catch { /* port taken by another program: try the next */ }
  }
  return fail(`Ports ${base}-${base + 9} are all taken by other programs. Close some programs and start the bot again.`);
}

// ---------- main ----------
prepareConsole();
if (configError) log(configError);

if (!SERVICE) {
  while (!(await trySignIn())) await sleep(5000);
  if (!settings.ready) fail(`Not set up yet (${CONFIG_PATH}). Start the bot normally and use its Setup page.`);
  termCode = termCodeFor(settings.raw.term) || fail(`The term "${settings.raw.term}" isn't offered anymore.`);
  if (args.reg) {
    if (!args.reg.adds.length) fail("usage: --reg ADD1,ADD2 [DROP1,DROP2]");
    log(errText(await register(termCode, args.reg.adds, args.reg.drops)));
  } else {
    try { await cycle(); } catch (e) { fail(String(e)); }
  }
  process.exit(0);
}

const url = await startServer();
if (!url) {
  console.log("Aggie Reg Bot is already running: opened its dashboard in your browser.");
  await sleep(4000);
  process.exit(0);
}
keepAwake();
console.log([
  "",
  "  Aggie Reg Bot is running.",
  "",
  "  KEEP THIS WINDOW OPEN. Closing it stops the bot.",
  `  Dashboard: ${url}   (opens in your browser; reopen it with this link anytime)`,
  `  Files: ${DATA_DIR}`,
  "",
].join("\n"));
if (!args.noOpen) openUrl(settings.ready ? url : `${url}/setup`);

let lastPreview = 0;
let seenVersion = -1;
let windowLogged = false;
for (;;) {
  if (!terms) {
    if (!(await trySignIn())) await sleep(3000);
    continue;
  }
  if (!settings.ready) { setStatus({ phase: "setup" }); await sleep(1000); continue; }
  const code = termCodeFor(settings.raw.term);
  if (!code) {
    setConfigError(`TAMU doesn't offer the term "${settings.raw.term}" anymore. Pick a term in Setup.`);
    setStatus({ phase: "setup" });
    await sleep(2000);
    continue;
  }
  termCode = code;
  if (seenVersion !== configVersion) { seenVersion = configVersion; lastPreview = 0; windowLogged = false; setStatus({ plan: null, watched: [], snapshotAt: null }); }
  const start = args.now ? 0 : settings.start;
  const now = Date.now();
  // Before the window: check the sign-in every 5 min (every 30 s while signed out) and show what it would do.
  if (start && now < start - 120000) {
    setStatus({ phase: "waiting" });
    if (now - lastPreview >= (status.session?.ok ? 5 * 60000 : 30000)) {
      lastPreview = now;
      try { await preview(); } catch (e) {
        log("ERROR", String(e));
        setStatus({ session: { ok: false, at: new Date().toISOString(), error: String(e) } });
        await loginAlert(e);
        if (e instanceof BrowserUnreachableError || /cdp/i.test(String(e))) resetConnection();
      }
    }
    await sleep(1000);
    continue;
  }
  // The last 2 minutes: armed; it starts 1 s early and retries until the time ticket opens.
  if (start && now < start - 1000) { setStatus({ phase: "armed" }); await sleep(Math.min(50, start - 1000 - now)); continue; }
  if (start && !windowLogged) { windowLogged = true; log("registration window reached"); }
  if (paused) { await sleep(1000); continue; }
  const t0 = Date.now();
  let again = false;
  try { again = await cycle(); } catch (e) {
    log("ERROR", String(e));
    setStatus({ lastError: { at: new Date().toISOString(), message: String(e) } });
    await loginAlert(e);
    if (e instanceof BrowserUnreachableError || /cdp|WebSocket|ECONNREFUSED|fetch failed/i.test(String(e))) resetConnection();
  }
  // Every 3 s for the first 15 min after the window opens, when seats move fastest.
  const fast = start && Date.now() >= start - 1000 && Date.now() - start < 15 * 60000;
  if (!again) await sleep(Math.max(0, (fast ? 3000 : settings.raw.pollSec * 1000) - (Date.now() - t0)));
}
