import { describe, expect, test } from "bun:test";
import { clockMinutes, courseKeys, createPlanner, fmtMeets, parseGoals, toSec, type Goal, type Sec } from "./planner";

const sec = (crn: string, course: string, instr: string, open: number, meets: [string, number, number][] = []): Sec => {
  const [subj, crs] = course.split(" ");
  return {
    crn, subj, crs, sec: "001", open, instr, credits: 3,
    meets: meets.flatMap(([d, a, b]) =>
      d.replace(/Th/g, "R").replace(/Su/g, "U").replace(/Sa/g, "S").split("").map(d => ({ d, a, b }))),
    honors: false, campus: "College Station",
  };
};
const goal = (course: string, extra: Partial<Goal> = {}): Goal => ({
  name: course, keys: [course], prefer: [], others: 1, crns: null, replaces: null,
  sameTime: false, coreq: [], allowEarlier: false, honors: false, ...extra,
});
const live = (...ss: Sec[]) => new Map(ss.map(s => [s.crn, s]));
const planner = (g: Goal[], cur: Sec[], ls: Sec[], opts: { bufferMin?: number; earlyBefore?: number; allowed?: (crn: string) => boolean } = {}) =>
  createPlanner({ goals: g, bufferMin: opts.bufferMin ?? 0, earlyBefore: opts.earlyBefore ?? 540, allowed: opts.allowed ?? (() => true) }).plan(cur, live(...ls));

describe("section parsing", () => {
  test("days, times and exam filtering", () => {
    const s = toSec({
      registrationNumber: 123456, subjectId: "CHEM", course: 107, sectionNumber: 501, openSeats: 2,
      instructor: [{ name: "A Smith" }, { name: "B Jones" }], creditsMin: 3,
      meetings: [
        { daysRaw: "MWF", startTime: 900, endTime: 950, meetingType: "LEC" },
        { daysRaw: "Th", startTime: 800, endTime: 850, meetingType: "LAB" },
        { daysRaw: "MW", startTime: 1800, endTime: 1900, meetingType: "EXAM" },
      ],
    });
    expect(s.crn).toBe("123456");
    expect(s.instr).toBe("A Smith; B Jones");
    expect(s.open).toBe(2);
    expect(fmtMeets(s)).toBe("MWF 9:00a-9:50a, R 8:00a-8:50a");
  });

  test("course keys and time parsing", () => {
    const fail = (m: string): never => { throw new Error(m); };
    expect(courseKeys("chem107", "x", fail)).toEqual(["CHEM 107"]);
    expect(courseKeys(["ENGR 216", "PHYS 216"], "x", fail)).toEqual(["ENGR 216", "PHYS 216"]);
    expect(clockMinutes("09:00", fail)).toBe(540);
    expect(() => clockMinutes("9", fail)).toThrow();
    expect(() => parseGoals([{ course: "NOPE" }], fail)).toThrow();
    expect(() => parseGoals([{ course: "CHEM 107", prefer: { Smith: false } }], fail)).not.toThrow();
  });
});

describe("planner", () => {
  test("picks the highest-rated open section", () => {
    const g = goal("CHEM 107", { prefer: [["smith", 3], ["jones", 2]], others: 1 });
    const p = planner([g], [], [sec("111111", "CHEM 107", "Jones", 5), sec("222222", "CHEM 107", "Smith", 1)]);
    expect(p).toMatchObject({ adds: ["222222"], drops: [], dropFirst: [] });
  });

  test("skips never-rated professors and closed sections", () => {
    const g = goal("CHEM 107", { prefer: [["bad", null]], others: 2 });
    expect(planner([g], [], [sec("111111", "CHEM 107", "Bad", 5)])).toBeNull();
    expect(planner([g], [], [sec("222222", "CHEM 107", "Good", 0)])).toBeNull();
    expect(planner([g], [], [sec("333333", "CHEM 107", "Good", 1)])?.adds).toEqual(["333333"]);
  });

  test("only moves to a strictly higher-rated section", () => {
    const g = goal("CHEM 107", { prefer: [["old", 3], ["new", 3], ["best", 4]], others: 0 });
    const cur = [sec("100001", "CHEM 107", "Old", 0)];
    expect(planner([g], cur, [sec("100002", "CHEM 107", "New", 5)])).toBeNull();
    const p = planner([g], cur, [sec("100002", "CHEM 107", "New", 5), sec("100003", "CHEM 107", "Best", 1)]);
    expect(p).toMatchObject({ adds: ["100003"], drops: ["100001"] });
  });

  test("respects the schedule buffer", () => {
    const g = goal("CHEM 107", { others: 2 });
    const other = sec("200001", "MATH 151", "Other", 0, [["M", 600, 660]]);
    expect(planner([g], [other], [sec("200002", "CHEM 107", "X", 5, [["M", 665, 720]])], { bufferMin: 10 })).toBeNull();
    expect(planner([g], [other], [sec("200003", "CHEM 107", "X", 5, [["M", 670, 720]])], { bufferMin: 10 })?.adds).toEqual(["200003"]);
  });

  test("does not add early classes unless allowed", () => {
    const g = goal("CHEM 107", { others: 2 });
    const early = [sec("300001", "CHEM 107", "X", 5, [["M", 480, 540]])];
    expect(planner([g], [], early, { earlyBefore: 540 })).toBeNull();
    expect(planner([goal("CHEM 107", { others: 2, allowEarlier: true })], [], early, { earlyBefore: 540 })?.adds).toEqual(["300001"]);
  });

  test("same-time swap only accepts identical meeting times", () => {
    const out = sec("400001", "HIST 105", "Out", 0, [["MWF", 600, 650]]);
    const g = goal("CHEM 107", { replaces: "400001", sameTime: true, others: 2 });
    expect(planner([g], [out], [sec("400002", "CHEM 107", "X", 5, [["MWF", 610, 660]])])).toBeNull();
    const p = planner([g], [out], [sec("400003", "CHEM 107", "Y", 5, [["MWF", 600, 650]])]);
    expect(p).toMatchObject({ adds: ["400003"], drops: ["400001"] });
  });

  test("overlapping drop and add go through dropFirst", () => {
    const old = sec("500001", "CHEM 107", "Old", 0, [["MWF", 600, 650]]);
    const g = goal("CHEM 107", { prefer: [["old", 1], ["new", 3]], others: 0 });
    const p = planner([g], [old], [sec("500002", "CHEM 107", "New", 5, [["MWF", 600, 650]])]);
    expect(p).toMatchObject({ adds: ["500002"], drops: ["500001"], dropFirst: ["500001"] });
  });

  test("corequisite lab is added/moved with the lecture", () => {
    const g = goal("CHEM 107", { others: 2, coreq: ["CHEM 117"] });
    const lec = sec("600001", "CHEM 107", "L", 5, [["MWF", 600, 650]]);
    const lab = sec("600002", "CHEM 117", "Lab", 5, [["T", 600, 750]]);
    expect(planner([g], [], [lec, lab])?.adds).toEqual(["600001", "600002"]);
    expect(planner([g], [], [lec, sec("600003", "CHEM 117", "Lab2", 5, [["M", 620, 700]])])).toBeNull();

    const oldLec = sec("600004", "CHEM 107", "Old", 0, [["MWF", 600, 650]]);
    const g2 = goal("CHEM 107", { prefer: [["old", 1], ["new", 3]], others: 0, coreq: ["CHEM 117"] });
    const p2 = planner([g2], [oldLec, lab], [sec("600005", "CHEM 107", "New", 5, [["MWF", 600, 650]])]);
    expect(p2).toMatchObject({ adds: ["600005"], drops: ["600004"] });
  });

  test("allowed predicate excludes sections", () => {
    const g = goal("CHEM 107", { others: 2 });
    const s = sec("700001", "CHEM 107", "X", 5);
    expect(planner([g], [], [s], { allowed: crn => crn !== "700001" })).toBeNull();
    expect(planner([g], [], [s])?.adds).toEqual(["700001"]);
  });

  test("snapshot reports schedule and watched sections", () => {
    const g = goal("CHEM 107", { others: 2 });
    const cur = [sec("800001", "MATH 151", "Other", 0)];
    const cand = sec("800002", "CHEM 107", "X", 4);
    const pl = createPlanner({ goals: [g], bufferMin: 0, earlyBefore: 540, allowed: () => true });
    const plan = pl.plan(cur, live(cand));
    const snap = pl.snapshot(cur, live(cand), plan);
    expect(snap.schedule.map(s => s.crn)).toEqual(["800001"]);
    expect(snap.watched.map(s => s.crn)).toContain("800002");
    expect(snap.plan?.adds).toEqual(["800002"]);
  });
});
