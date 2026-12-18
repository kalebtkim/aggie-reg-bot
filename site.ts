// Schedule Builder access: the bot drives its own Chromium window over the DevTools protocol, so every API call
// runs inside your signed-in session, and registers over Schedule Builder's socket.io API like its Register button.
import { join } from "node:path";
import { DATA_DIR, settings } from "./config";
import { log } from "./log";
import { findBrowser } from "./platform";
import { toSec, type RawSection, type Sec } from "./planner";

const sleep = Bun.sleep;
export const origin = () => `https://${settings.raw.school}.collegescheduler.com`;
const termPath = (term: string) => encodeURIComponent(term);
const home = () => (settings.raw.term ? `${origin()}/terms/${termPath(settings.raw.term)}/currentschedule` : `${origin()}/`);
const cdpBase = () => `http://127.0.0.1:${settings.raw.cdpPort}`;

export class NoBrowserError extends Error {}
// The browser is installed but couldn't be started or reached (its DevTools port or tab didn't answer).
export class BrowserUnreachableError extends Error {}

export const browserUp = () => fetch(`${cdpBase()}/json/version`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);

// (Re)launches the browser whenever its DevTools port stops answering. Its own profile keeps the NetID
// "stay signed in" and Duo "trust this browser" cookies, so later sign-ins are silent.
async function ensureBrowser() {
  if (await browserUp()) return;
  const bin = findBrowser(settings.raw.browser);
  if (!bin) throw new NoBrowserError(settings.raw.browser
    ? `The browser in config.json (${settings.raw.browser}) doesn't exist.`
    : "No Microsoft Edge, Google Chrome, or Brave found. Install Google Chrome and start the bot again.");
  log("opening the sign-in browser:", bin);
  Bun.spawn([bin, `--remote-debugging-port=${settings.raw.cdpPort}`, `--user-data-dir=${join(DATA_DIR, "browser-profile")}`,
    "--no-first-run", "--no-default-browser-check", home()],
  { stdio: ["ignore", "ignore", "ignore"] }).unref();
  for (let i = 0; i < 60 && !(await browserUp()); i++) await sleep(500);
  if (!(await browserUp())) throw new BrowserUnreachableError(`The sign-in browser (${bin}) started but didn't open port ${settings.raw.cdpPort}. Close every window of it and the bot reopens it.`);
}

type CdpTarget = { id: string; type: string; url: string; webSocketDebuggerUrl: string };
type CdpReply = { id?: number; result?: { result?: { value?: unknown }; exceptionDetails?: { text: string } }; error?: { message: string } };
let cdpWs: WebSocket | null = null;
let pageId = "";
let cdpId = 0;
const pending = new Map<number, (v: CdpReply) => void>();
const cdpJson = async <R>(path: string, init: RequestInit = {}): Promise<R> =>
  (await fetch(`${cdpBase()}${path}`, { ...init, signal: AbortSignal.timeout(5000) })).json() as Promise<R>;

async function cdpConnect() {
  await ensureBrowser();
  const pages = (await cdpJson<CdpTarget[]>("/json/list")).filter(p => p.type === "page" && !p.url.startsWith("http://127.0.0.1"));
  // The profile is the bot's own: reuse its Schedule Builder tab, else a blank one, else whatever tab is open
  // (it may be sitting on the NetID sign-in page).
  const page = pages.find(p => p.id === pageId) ?? pages.find(p => p.url.startsWith(origin())) ?? pages.find(p => /^(about:blank|chrome:\/\/newtab|edge:\/\/newtab)/.test(p.url))
    ?? pages[0] ?? await cdpJson<CdpTarget>(`/json/new?${home()}`, { method: "PUT" });
  pageId = page.id;
  // Restored background tabs have no renderer and never answer; bringing the tab to the front loads it.
  await fetch(`${cdpBase()}/json/activate/${page.id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.onmessage = e => { const m = JSON.parse(String(e.data)) as CdpReply; if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } };
  ws.onclose = () => { if (cdpWs === ws) cdpWs = null; };
  const open = Promise.withResolvers<unknown>();
  ws.onopen = open.resolve;
  ws.onerror = () => open.reject(new Error("cdp: couldn't connect to the browser tab"));
  setTimeout(() => open.reject(new Error("cdp: websocket open timeout")), 10000);
  await open.promise;
  cdpWs = ws;
}
export function resetConnection() {
  cdpWs?.close();
  cdpWs = null;
}
// Brings the sign-in window's tab to the front (Setup page's "Show sign-in window" button).
export async function showBrowser() {
  await ensureBrowser();
  if (!cdpWs) await cdpConnect();
  await cdp("Page.bringToFront", {}, 3000).catch(() => {});
}

async function cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000) {
  if (!cdpWs) {
    await cdpConnect().catch((e: unknown) => {
      throw e instanceof NoBrowserError || e instanceof BrowserUnreachableError ? e : new BrowserUnreachableError(`Couldn't connect to the sign-in browser: ${e instanceof Error ? e.message : e}`);
    });
  }
  const id = ++cdpId;
  const { promise, resolve } = Promise.withResolvers<CdpReply>();
  pending.set(id, resolve);
  cdpWs!.send(JSON.stringify({ id, method, params }));
  const m = await Promise.race([promise, sleep(timeoutMs).then((): CdpReply => ({ error: { message: "cdp timeout" } }))]);
  pending.delete(id);
  if (m.error) throw new Error(`cdp: ${m.error.message}`);
  return m.result ?? {};
}
async function evaluate(expression: string, timeoutMs?: number): Promise<unknown> {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result?.value;
}

// A fresh sign-in lands on /entry ("Select Term", another term preselected); term-scoped API calls 404 until a
// term is saved there.
async function selectTermIfNeeded() {
  const v = await evaluate(`(() => {
    const radio = document.getElementById(${JSON.stringify(settings.raw.term)});
    const save = [...document.querySelectorAll("button")].find(b => /Save and Continue/i.test(b.innerText));
    if (!radio || !save) return "no-form";
    radio.click(); save.click(); return "saved";
  })()`);
  if (v === "saved") { log("selected term", settings.raw.term); await sleep(3000); }
}
// Waits until the tab sits on Schedule Builder, fully loaded. A blank or crashed tab is sent there; a tab on
// another site (NetID / Duo) gets 20 s to finish a silent sign-in, then means you have to sign in. It is never
// navigated away from the sign-in page, so a sign-in in progress is left alone.
async function ensureOnSite() {
  const deadline = Date.now() + 20000;
  let navigated = false;
  while (Date.now() < deadline) {
    // A tab that doesn't answer yet (still loading) is retried; a browser that can't be opened or reached is an error.
    const v = await evaluate("location.href + '|' + document.readyState", 3000).catch((e: unknown) => {
      if (e instanceof NoBrowserError || e instanceof BrowserUnreachableError) throw e;
      return null;
    });
    const [href, ready] = typeof v === "string" ? [v.slice(0, v.lastIndexOf("|")), v.slice(v.lastIndexOf("|") + 1)] : ["", ""];
    if (href.startsWith(origin() + "/") && ready === "complete") {
      if (new URL(href).pathname.startsWith("/entry") && settings.raw.term) await selectTermIfNeeded();
      return;
    }
    if (!navigated && (/^(about:|chrome:|chrome-error:|edge:|brave:|data:)/.test(href) || (!href && Date.now() > deadline - 10000))) {
      navigated = true;
      await cdp("Page.navigate", { url: home() }, 3000).catch(() => {});
    }
    await sleep(500);
  }
  throw new Error("AUTH? not signed in: sign in to TAMU (NetID + Duo) in the bot's browser window");
}
async function pageFetch(path: string): Promise<{ status: number; text: string }> {
  // An expired session redirects the API call to the cross-origin sign-in page, which the browser blocks
  // ("Failed to fetch"); that comes back as status 0.
  const v = await evaluate(`fetch(${JSON.stringify(path)}, {credentials:"include"}).then(async r => JSON.stringify({status:r.status, text: await r.text()}), e => JSON.stringify({status:0, text:String(e)}))`);
  return JSON.parse(String(v));
}
// Schedule Builder's own cookie is session-only; the NetID + Duo cookies let a reload sign in again without a
// prompt, so try that once before declaring the sign-in lost.
async function pageJson<R>(path: string): Promise<R> {
  await ensureOnSite();
  const bad = (r: { status: number; text: string }) => r.status !== 200 || r.text.trimStart().startsWith("<");
  let r = await pageFetch(path);
  if (bad(r)) {
    log(`${path} -> ${r.status}; reloading Schedule Builder for a silent sign-in`);
    await cdp("Page.navigate", { url: home() });
    await sleep(2000);
    await ensureOnSite();
    r = await pageFetch(path);
    if (bad(r)) throw new Error(r.status === 0 || r.text.trimStart().startsWith("<") ? `AUTH? ${path} -> ${r.status}` : `${path} -> ${r.status}: ${r.text.slice(0, 200)}`);
  }
  return JSON.parse(r.text) as R;
}

// ---------- Schedule Builder data ----------
export type Term = { id: string; title?: string; code: string };
export const fetchTerms = () => pageJson<Term[]>("/api/terms");
export async function courseSections(course: string, term = settings.raw.term): Promise<Sec[]> {
  const [subj, crs] = course.split(" ");
  const j = await pageJson<{ sections?: RawSection[] }>(`/api/terms/${termPath(term)}/subjects/${encodeURIComponent(subj)}/courses/${encodeURIComponent(crs)}/regblocks`);
  return (j.sections ?? []).map(toSec);
}
export async function liveSections(courses: string[]): Promise<Map<string, Sec>> {
  const m = new Map<string, Sec>();
  for (const list of await Promise.all(courses.map(c => courseSections(c)))) for (const s of list) m.set(s.crn, s);
  return m;
}
export async function currentSchedule(term = settings.raw.term): Promise<Sec[]> {
  const j = await pageJson<RawSection[] | { sections?: RawSection[] }>(`/api/terms/${termPath(term)}/currentschedule`);
  return (Array.isArray(j) ? j : j.sections ?? []).map(toSec).filter(s => !/drop|withdr/i.test(s.status || ""));
}

// ---------- registration over socket.io ----------
export type RegResponse = {
  errors?: { message: string }[]; error?: string;
  regNumberResponses?: { regNumber: string | number; status: string; deleted?: boolean; sectionMessages?: { message: string }[] }[];
};
// The by-CRN payload is what the Register-by-CRN box sends; if the server rejects its shape, retry once with
// explicit "RW" add actions (the cart's shape).
export async function register(termCode: string, adds: string[], drops: string[]) {
  const res = await registerOnce(termCode, adds, drops, false);
  const errs = JSON.stringify(res.errors ?? "");
  const shapeError = !res.regNumberResponses?.length && /VALIDATION|INVALID|action/i.test(errs) && !/Time Ticket/i.test(errs);
  return shapeError ? registerOnce(termCode, adds, drops, true) : res;
}
async function registerOnce(termCode: string, adds: string[], drops: string[], explicitAction: boolean): Promise<RegResponse> {
  const school = settings.raw.school;
  const tok = (await pageJson<{ accessToken: string }>("/api/oauth/student/client-credentials/token")).accessToken;
  const userId = Number(JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).sub.split(":")[1]);
  const payload: Record<string, unknown> = {
    subdomain: school, type: "ENROLL_BY_CRN", userId, termCode,
    regNumberRequests: [...drops.map(r => ({ regNumber: r, action: "DW" })), ...adds.map(r => (explicitAction ? { regNumber: r, action: "RW" } : { regNumber: r }))],
    additionalData: { altPin: "" },
  };
  // Drops only happen if every add succeeds.
  const conditional = drops.length > 0 && adds.length > 0;
  if (conditional) payload.conditionalAddDrop = "Y";
  log("REGISTER", payload.regNumberRequests, conditional ? "(conditional)" : "");
  // Bun's WebSocket accepts headers; the DOM typing doesn't know that.
  const ws = new WebSocket("wss://api.collegescheduler.com/socket.io/?EIO=3&transport=websocket", { headers: { Origin: origin() } } as unknown as string[]);
  let n = 0;
  const acks = new Map<number, (v: { success?: boolean } | undefined) => void>();
  const response = Promise.withResolvers<RegResponse>();
  const synced = Promise.withResolvers<RegResponse>();
  const emit = (ev: string, data: unknown) => {
    const id = n++;
    const ack = Promise.withResolvers<{ success?: boolean } | undefined>();
    acks.set(id, ack.resolve);
    ws.send(`42${id}${JSON.stringify([ev, data])}`);
    return ack.promise;
  };
  ws.onmessage = e => {
    const s = String(e.data);
    if (s === "2") return ws.send("3");
    const m = s.match(/^43(\d+)(.*)$/s);
    if (m) { acks.get(+m[1])?.(JSON.parse(m[2])[0]); return; }
    if (s.startsWith("42")) {
      const [ev, d] = JSON.parse(s.slice(2));
      if (ev === "registration-response") response.resolve(d);
      if (ev === "current-schedule-response") synced.resolve(d);
    }
  };
  const open = Promise.withResolvers<unknown>();
  ws.onopen = open.resolve;
  ws.onerror = () => open.reject(new Error("registration socket failed to connect"));
  await open.promise;
  await sleep(300);
  const auth = await Promise.race([emit("authorize", { token: tok }), sleep(10000).then(() => ({ success: false }))]);
  if (!auth?.success) { ws.close(); throw new Error("registration socket: authorize failed " + JSON.stringify(auth)); }
  // The web UI refreshes Banner's copy of the schedule before every registration; mirror it, but don't let a
  // slow or failed sync block the request (the registration response reports the real outcome).
  emit("current-schedule-request", { environment: school, termCode, additionalData: { altPin: "" } });
  const sync = await Promise.race([synced.promise, sleep(4000).then((): RegResponse => ({ errors: [{ message: "sync timeout" }] }))]);
  if (sync.errors?.length) log("pre-sync:", sync.errors.map(x => x.message).join("; "));
  log("ACK", await emit("registration-request", payload));
  const res = await Promise.race([response.promise, sleep(60000).then((): RegResponse => ({ error: "timeout" }))]);
  ws.close();
  log("RESULT", res);
  return res;
}
// Top-level errors (time ticket, SIS down) plus each section's status and messages (hours limit,
// prerequisite, restriction, closed section, time conflict).
export function errText(r: RegResponse) {
  const top = (r.errors ?? []).map(e => e.message);
  const per = (r.regNumberResponses ?? []).map(x => `${x.regNumber}: ${x.status}${(x.sectionMessages ?? []).map(m => ` - ${m.message}`).join("")}`);
  const all = [...top, ...per];
  return all.length ? all.join("\n") : JSON.stringify(r);
}
