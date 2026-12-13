import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseSchedules, dueJobs, zonedNow, fillTemplate, Scheduler, type ScheduledJob,
} from "../../src/scheduler/scheduler.js";

const job = (over: Partial<ScheduledJob> = {}): ScheduledJob => ({
  name: "standup", channel: "work", time: "09:00", days: ["mon", "tue", "wed", "thu", "fri"],
  timezone: "Europe/London", prompt: "/standup {date}", title: "Standup · {date}", ...over,
});

describe("parseSchedules", () => {
  it("accepts the repo's schedules.json", () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "../../schedules.json"), "utf8"));
    const jobs = parseSchedules(raw);
    expect(jobs.map((j) => j.name)).toContain("standup");
  });

  it.each([
    ["not an array", {}],
    ["bad time", [{ ...job(), time: "9:00" }]],
    ["bad day", [{ ...job(), days: ["monday"] }]],
    ["no days", [{ ...job(), days: [] }]],
    ["bad timezone", [{ ...job(), timezone: "Mars/Olympus" }]],
    ["bad channel", [{ ...job(), channel: "../etc" }]],
    ["bad model", [{ ...job(), model: "gpt" }]],
    ["empty prompt", [{ ...job(), prompt: " " }]],
    ["duplicate names", [job(), job()]],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseSchedules(raw)).toThrow();
  });
});

describe("zonedNow", () => {
  it("uses GMT in winter", () => {
    const z = zonedNow(new Date("2026-12-10T09:00:00Z"), "Europe/London");
    expect(z).toMatchObject({ ymd: "2026-12-10", weekday: "thu", minutes: 9 * 60 });
    expect(z.long).toBe("Thursday 10 December 2026");
  });

  it("uses BST in summer", () => {
    const z = zonedNow(new Date("2026-07-01T08:00:00Z"), "Europe/London");
    expect(z).toMatchObject({ ymd: "2026-07-01", weekday: "wed", minutes: 9 * 60 });
  });

  it("handles midnight as hour 0", () => {
    expect(zonedNow(new Date("2026-12-10T00:05:00Z"), "Europe/London").minutes).toBe(5);
  });
});

describe("dueJobs", () => {
  const none = () => undefined;

  it("is due at 9:00 London on a weekday, in both GMT and BST", () => {
    expect(dueJobs([job()], new Date("2026-12-10T09:00:00Z"), none)).toHaveLength(1);
    expect(dueJobs([job()], new Date("2026-07-01T08:00:00Z"), none)).toHaveLength(1);
    // 9:00 UTC in summer is 10:00 London: still inside the grace window.
    expect(dueJobs([job()], new Date("2026-07-01T07:59:00Z"), none)).toHaveLength(0);
  });

  it("is not due before the time, or after the grace window", () => {
    expect(dueJobs([job()], new Date("2026-12-10T08:59:00Z"), none)).toHaveLength(0);
    expect(dueJobs([job()], new Date("2026-12-10T10:59:00Z"), none)).toHaveLength(1);
    expect(dueJobs([job()], new Date("2026-12-10T11:01:00Z"), none)).toHaveLength(0);
  });

  it("skips days not listed (weekends)", () => {
    expect(dueJobs([job()], new Date("2026-12-12T09:00:00Z"), none)).toHaveLength(0); // Saturday
    expect(dueJobs([job()], new Date("2026-12-14T09:00:00Z"), none)).toHaveLength(1); // Monday
  });

  it("doesn't run twice on the same day", () => {
    expect(dueJobs([job()], new Date("2026-12-10T09:30:00Z"), () => "2026-12-10")).toHaveLength(0);
    expect(dueJobs([job()], new Date("2026-12-10T09:30:00Z"), () => "2026-12-09")).toHaveLength(1);
  });

  it("skips disabled jobs", () => {
    expect(dueJobs([job({ enabled: false })], new Date("2026-12-10T09:00:00Z"), none)).toHaveLength(0);
  });
});

describe("fillTemplate", () => {
  it("replaces every {date}", () => {
    const local = zonedNow(new Date("2026-12-10T09:00:00Z"), "Europe/London");
    expect(fillTemplate("{date} / {date}", local)).toBe("Thursday 10 December 2026 / Thursday 10 December 2026");
  });
});

describe("Scheduler", () => {
  const memoryStore = () => {
    const m = new Map<string, string>();
    return { getLastScheduledRun: (n: string) => m.get(n), setLastScheduledRun: (n: string, d: string) => void m.set(n, d) };
  };

  it("fires a due job once with the date filled in, then not again that day", async () => {
    const fire = vi.fn().mockResolvedValue(undefined);
    let now = new Date("2026-12-10T09:00:10Z");
    const s = new Scheduler([job()], memoryStore(), fire, () => now);
    await s.tick();
    now = new Date("2026-12-10T09:00:40Z");
    await s.tick();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledWith(expect.objectContaining({ name: "standup" }),
      "/standup Thursday 10 December 2026", "Standup · Thursday 10 December 2026");
    now = new Date("2026-12-11T09:00:10Z");
    await s.tick();
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry a job whose start failed", async () => {
    const fire = vi.fn().mockRejectedValue(new Error("no channel"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = new Scheduler([job()], memoryStore(), fire, () => new Date("2026-12-10T09:00:00Z"));
    await s.tick();
    await s.tick();
    expect(fire).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
