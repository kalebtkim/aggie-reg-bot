import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "aggie-config-test-"));
const configPath = join(dir, "config.json");
process.env.XDG_DATA_HOME = dir;
process.argv.push("--config", configPath);
// Static imports run before these assignments; config.ts reads process.argv and XDG_DATA_HOME at load time.
const { ConfigError, validate, save } = await import("./config.ts");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("config validation", () => {
  test("defaults and a complete config", () => {
    expect(validate({}).ready).toBe(false);
    const s = validate({
      school: "tamu", term: "202610", pollSec: 5, bufferMin: 15, earlyBefore: "08:30",
      ntfyTopic: "my_topic-1", excludeCrns: ["123456"], dropOnMaxHoursError: ["654321"],
      goals: [{ course: "CHEM 107", prefer: { Smith: 3, Bad: false }, others: false, coreq: "CHEM 117", replaces: "111111", sameTime: true, allowEarlier: true, honors: true }],
    });
    expect(s.ready).toBe(true);
    expect(s.goals[0].coreq).toEqual(["CHEM 117"]);
    expect(s.goals[0].others).toBeNull();
    expect(s.goals[0].prefer).toEqual([["smith", 3], ["bad", null]]);
    expect(s.early).toBe(510);
  });

  test("rejects bad values with ConfigError", () => {
    const bad = [
      { school: "TAMU" }, { pollSec: 2 }, { bufferMin: 99 }, { ntfyTopic: "a b" }, { excludeCrns: ["12"] },
      { dropOnMaxHoursError: "123456" }, { earlyBefore: "25:00" }, { startAt: "not a date" },
      { goals: {} }, { goals: [{ course: "BAD" }] }, { goals: [{ course: "CHEM 107", others: "no" }] },
    ];
    for (const input of bad) expect(() => validate(input)).toThrow(ConfigError);
  });

  test("save writes the normalized config", () => {
    const s = save({ term: "202610", pollSec: 10, goals: [{ course: "CHEM 107", prefer: { Smith: 3 }, others: false }] });
    expect(s.ready).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf8")).goals[0].course).toBe("CHEM 107");
  });
});
