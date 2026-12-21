// Section planning: which add/drop requests move your schedule toward the goals in config.toml.
// Pure functions over Schedule Builder section data; no network.

export type Meet = { d: string; a: number; b: number }; // day (MTWRFSU), start/end in minutes after midnight
export type Sec = {
  crn: string; subj: string; crs: string; sec: string; open: number; instr: string; credits: number;
  meets: Meet[]; status?: string; honors: boolean; campus: string;
};
// dropFirst: drops that share class time with an add. TAMU checks time conflicts before conditional drops, so these
// go out in their own request before the adds (and are re-added if the adds fail).
export type Step = { adds: string[]; drops: string[]; dropFirst: string[]; why: string };
// Steps go out as separate registration requests, in goal order; adds/drops/why summarize them all.
export type Plan = Step & { steps: Step[] };
export type Goal = {
  name: string;
  keys: string[]; // "CHEM 107"; several for cross-listed courses ("ENGR 216", "PHYS 216")
  prefer: [string, number | null][]; // lowercased instructor name (or part of it) or CRN -> score; null = never
  others: number | null; // score for sections no prefer entry matches; null = never take them
  crns: Set<string> | null; // only these sections, when set
  replaces: string | null; // enrolled CRN to drop when adding this course
  sameTime: boolean; // with replaces: only take sections meeting at exactly the replaced class's days and times
  coreq: string[]; // course that must move in the same request (lecture + lab)
  allowEarlier: boolean; // may a move add meetings before earlyBefore
  honors: boolean; // may it pick Honors sections
};

// Section JSON as Schedule Builder returns it (regblocks, currentschedule); only the fields read here.
export type RawSection = {
  registrationNumber: string | number; subjectId?: string; subject?: string; course: string | number; sectionNumber: string | number;
  openSeats?: number; instructor?: { name: string }[]; creditsMin?: number; credits?: number; enrollmentStatus?: string; isHonors?: boolean;
  campusDescription?: string; campus?: string; campusCode?: string;
  meetings?: { startTime?: number | null; endTime?: number | null; meetingType?: string; daysRaw?: string; days?: string }[];
};

export const courseKey = (s: Sec) => `${s.subj} ${s.crs}`;

const hhmm = (n: number) => Math.floor(n / 100) * 60 + (n % 100);
function parseDays(s: string): string[] {
  const out: string[] = [];
  const u = (s || "").replace(/Th/gi, "R").replace(/Su/gi, "U").replace(/Sa/gi, "S");
  for (const ch of u.toUpperCase()) if ("MTWRFSU".includes(ch)) out.push(ch);
  return out;
}
// Schedule Builder section JSON (regblocks / currentschedule) -> Sec. Exam meetings are ignored.
export function toSec(s: RawSection): Sec {
  const meets: Meet[] = [];
  for (const m of s.meetings || []) {
    if (m.startTime == null || m.endTime == null || /EXAM/i.test(m.meetingType || "")) continue;
    for (const d of parseDays(m.daysRaw || m.days || "")) meets.push({ d, a: hhmm(m.startTime), b: hhmm(m.endTime) });
  }
  return {
    crn: String(s.registrationNumber), subj: s.subjectId || s.subject || "", crs: String(s.course), sec: String(s.sectionNumber),
    open: Math.max(0, s.openSeats ?? 0), instr: (s.instructor || []).map(i => i.name).join("; "), credits: s.creditsMin ?? s.credits ?? 0,
    meets, status: s.enrollmentStatus, honors: !!s.isHonors, campus: String(s.campusDescription ?? s.campus ?? s.campusCode ?? ""),
  };
}

// "09:00" / "9:00" -> minutes after midnight.
export function clockMinutes(v: string, fail: (msg: string) => never): number {
  const m = String(v).match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) fail(`"${v}" is not a time like "09:00"`);
  return +m![1] * 60 + +m![2];
}

// "chem107", "CHEM-107", ["ENGR 216", "PHYS 216"], "ENGR 216, PHYS 216" -> ["CHEM 107"] / ["ENGR 216", "PHYS 216"].
export function courseKeys(v: unknown, where: string, fail: (msg: string) => never): string[] {
  const items = (Array.isArray(v) ? v : v == null ? [] : [v]).flatMap(x => String(x).split(/[,/;]/)).map(x => x.trim()).filter(Boolean);
  return [...new Set(items.map(x => {
    const m = x.toUpperCase().match(/^([A-Z]{2,5})[\s-]*(\d{3,4}[A-Z]?)$/);
    return m ? `${m[1]} ${m[2]}` : fail(`${where}: "${x}" is not a course like "CHEM 107"`);
  }))];
}

export function parseGoals(raw: unknown, fail: (msg: string) => never): Goal[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item: unknown, i: number) => {
    const at = `Class #${i + 1}`;
    if (!item || typeof item !== "object") fail(`${at} is not a goal object`);
    const g = item as Record<string, unknown>;
    const keys = courseKeys(g.course, at, fail);
    if (!keys.length) fail(`${at}: enter a course like "CHEM 107"`);
    const prefer = Object.entries((g.prefer ?? {}) as Record<string, unknown>).map(([k, v]) => {
      if (typeof v !== "number" && v !== false) fail(`${at}: rating for "${k}" must be a number or false`);
      return [k.trim().toLowerCase(), v === false ? null : (v as number)] as [string, number | null];
    }).filter(([k]) => k); // an empty name would match every section
    if (g.others !== undefined && g.others !== false && typeof g.others !== "number") fail(`${at}: "others" must be a number or false`);
    return {
      name: keys.join("/"), keys, prefer,
      others: g.others === false ? null : typeof g.others === "number" ? g.others : 0,
      crns: Array.isArray(g.crns) && g.crns.length ? new Set(g.crns.map(String)) : null,
      replaces: g.replaces ? String(g.replaces) : null,
      sameTime: !!g.replaces && !!g.sameTime,
      coreq: courseKeys(g.coreq, `${at} (lab)`, fail),
      allowEarlier: !!g.allowEarlier,
      honors: !!g.honors,
    };
  });
}

export const fmtTime = (n: number) => `${Math.floor(n / 60) % 12 || 12}:${String(n % 60).padStart(2, "0")}${n >= 720 ? "p" : "a"}`;
export function fmtMeets(s: Sec) {
  const byTime = new Map<string, string>();
  for (const m of s.meets) { const k = `${fmtTime(m.a)}-${fmtTime(m.b)}`; byTime.set(k, (byTime.get(k) ?? "") + m.d); }
  return [...byTime].map(([t, d]) => `${d} ${t}`).join(", ") || "online/TBA";
}
export const brief = (s: Sec) => ({ crn: s.crn, course: courseKey(s), sec: s.sec, instr: s.instr, open: s.open, credits: s.credits, meets: fmtMeets(s) });

export function createPlanner(o: { goals: Goal[]; bufferMin: number; earlyBefore: number; allowed: (crn: string) => boolean }) {
  const { goals, bufferMin, earlyBefore, allowed } = o;
  const clash = (x: Sec, y: Sec, gap: number) => x.meets.some(a => y.meets.some(b => a.d === b.d && a.a < b.b + gap && b.a < a.b + gap));
  const conflict = (x: Sec, y: Sec) => clash(x, y, bufferMin);
  const fitsAll = (x: Sec, others: Sec[]) => others.every(y => y === x || !conflict(x, y));
  const early = (s: Sec) => s.meets.filter(m => m.a < earlyBefore).length;
  // Meetings identical to the enrolled section's: breaks ties toward keeping your current times.
  const sameMeets = (s: Sec, c: Sec) => s.meets.filter(m => c.meets.some(n => n.d === m.d && n.a === m.a && n.b === m.b)).length;
  const slots = (s: Sec) => s.meets.map(m => `${m.d}${m.a}-${m.b}`).sort().join();
  const inGoal = (g: Goal, s: Sec) => g.keys.includes(courseKey(s));

  // Highest matching prefer entry (CRN, or part of the instructor names), else the goal's default. Any matching
  // "never" entry rules the section out.
  function rate(g: Goal, s: Sec): number | null {
    let best: number | null = null;
    const instr = s.instr.toLowerCase();
    for (const [k, v] of g.prefer) {
      if (k !== s.crn && (/^\d+$/.test(k) || !instr.includes(k))) continue;
      if (v == null) return null;
      best = best == null ? v : Math.max(best, v);
    }
    return best ?? g.others;
  }
  const eligible = (g: Goal, s: Sec) => allowed(s.crn) && (!g.crns || g.crns.has(s.crn)) && (g.honors || !s.honors) && rate(g, s) != null;
  // The enrolled class this goal replaces (only while you're not in the goal's course yet).
  const replaced = (g: Goal, cur: Sec[]) => !g.replaces || cur.some(s => inGoal(g, s)) ? undefined : cur.find(s => s.crn === g.replaces);
  // "Same time" goals only take sections in the replaced class's time slot; once it's replaced, any section.
  const inSlot = (g: Goal, s: Sec, out: Sec | undefined) => !g.sameTime || !out || (s.meets.length > 0 && slots(s) === slots(out));

  // One goal's best move against the current schedule, or null when nothing open beats what you have.
  function planGoal(g: Goal, cur: Sec[], live: Map<string, Sec>): Step | null {
    const c = cur.find(s => inGoal(g, s));
    const out = replaced(g, cur);
    const cc = g.coreq.length ? cur.find(s => g.coreq.includes(courseKey(s))) : undefined;
    const rest = cur.filter(s => s !== c && s !== out && s !== cc);
    const base = c ? rate(g, c) ?? -Infinity : -Infinity;
    const cands = [...live.values()]
      .filter(s => inGoal(g, s) && s.crn !== c?.crn && s.open > 0 && eligible(g, s) && rate(g, s)! > base
        && (g.allowEarlier || early(s) <= (c ? early(c) : 0)) && inSlot(g, s, out) && fitsAll(s, rest))
      .sort((x, y) => rate(g, y)! - rate(g, x)! || early(x) - early(y) || (c ? sameMeets(y, c) - sameMeets(x, c) : 0) || y.open - x.open);
    for (const s of cands) {
      // Co-requisite: keep the enrolled one when it still fits, else the open section that fits with the fewest early meetings.
      let lab: Sec | undefined;
      if (g.coreq.length) {
        lab = cc && fitsAll(cc, [...rest, s]) ? cc
          : [...live.values()]
            .filter(l => g.coreq.includes(courseKey(l)) && l.open > 0 && allowed(l.crn) && (g.honors || !l.honors) && fitsAll(l, [...rest, s]) && !conflict(l, s))
            .sort((x, y) => early(x) - early(y) || y.open - x.open)[0];
        if (!lab) continue;
      }
      const addSecs = [s], dropSecs: Sec[] = [];
      if (c) dropSecs.push(c);
      if (out) dropSecs.push(out);
      if (lab && lab !== cc) { addSecs.push(lab); if (cc) dropSecs.push(cc); }
      const dropFirst = dropSecs.filter(d => addSecs.some(a => clash(a, d, 0))).map(d => d.crn);
      const who = (x: Sec) => x.instr || "TBA";
      const why = `${g.name}: ${courseKey(s)}-${s.sec} (${who(s)}, score ${rate(g, s)})`
        + (c ? ` replacing ${c.sec} (${who(c)})` : out ? ` replacing ${courseKey(out)}-${out.sec}` : "")
        + (lab && lab !== cc ? ` + ${courseKey(lab)}-${lab.sec}` : "");
      return { adds: addSecs.map(x => x.crn), drops: dropSecs.map(x => x.crn), dropFirst, why };
    }
    return null;
  }

  // Independent moves, one per goal in config order (most important first); each is its own request, so one
  // that keeps failing never holds up the others.
  function plan(cur: Sec[], live: Map<string, Sec>): Plan | null {
    const steps = goals.map(g => planGoal(g, cur, live)).filter((s): s is Step => !!s);
    if (!steps.length) return null;
    return { adds: steps.flatMap(s => s.adds), drops: steps.flatMap(s => s.drops), dropFirst: steps.flatMap(s => s.dropFirst), why: steps.map(s => s.why).join("; "), steps };
  }

  // What the dashboard shows: your schedule, every section the goals would take (with live seats and score), the plan.
  function snapshot(cur: Sec[], live: Map<string, Sec>, p: Plan | null) {
    const watched = [...live.values()].flatMap(s => {
      const g = goals.find(g => inGoal(g, s));
      const enrolled = cur.some(c => c.crn === s.crn);
      return g && (enrolled || eligible(g, s) && inSlot(g, s, replaced(g, cur))) ? [{ ...brief(s), enrolled, score: rate(g, s) }] : [];
    });
    return { schedule: cur.map(brief), watched, plan: p, snapshotAt: new Date().toISOString() };
  }

  return { plan, snapshot };
}
