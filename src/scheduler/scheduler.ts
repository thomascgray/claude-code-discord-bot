/**
 * Scheduled jobs: at a set local time on set weekdays, the bot posts a
 * message in a channel, opens a thread on it and runs a prompt there, exactly
 * as if Tom had typed it (same runner, same permission policy).
 *
 * Jobs come from schedules.json, deployed with the code into the root-owned
 * /opt/claude-discord-bot. It deliberately does NOT live in a home folder:
 * a scheduled #work job runs with work credentials, so whoever can edit the
 * schedule can drive work Claude, and `tom` must not be able to.
 *
 * A run that was missed (bot down at the time) still fires if it's less than
 * GRACE_MINUTES late. The last run date per job is stored, so restarts never
 * fire a job twice on the same day.
 */
import * as fs from "node:fs";

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface ScheduledJob {
  /** Unique id, also the key for "already ran today". */
  name: string;
  /** Channel name (e.g. "work"); routing and permissions follow it as usual. */
  channel: string;
  /** Local time, "HH:MM" (24h). */
  time: string;
  days: Weekday[];
  /** IANA zone, e.g. "Europe/London" (handles GMT/BST). */
  timezone: string;
  /** Prompt to run. "{date}" becomes e.g. "Wednesday 10 December 2026". */
  prompt: string;
  /** Thread title. "{date}" works here too. */
  title: string;
  model?: "opus" | "sonnet" | "haiku";
  enabled?: boolean;
}

export const GRACE_MINUTES = 120;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Validate parsed JSON into jobs. Throws with a readable message on bad input. */
export function parseSchedules(raw: unknown): ScheduledJob[] {
  if (!Array.isArray(raw)) throw new Error("schedules must be a JSON array");
  const seen = new Set<string>();
  return raw.map((j: any, i) => {
    const where = `schedule #${i + 1}${j?.name ? ` (${j.name})` : ""}`;
    if (!j || typeof j !== "object") throw new Error(`${where}: not an object`);
    if (typeof j.name !== "string" || !NAME_RE.test(j.name)) throw new Error(`${where}: bad name`);
    if (seen.has(j.name)) throw new Error(`${where}: duplicate name`);
    seen.add(j.name);
    if (typeof j.channel !== "string" || !NAME_RE.test(j.channel)) throw new Error(`${where}: bad channel`);
    if (typeof j.time !== "string" || !TIME_RE.test(j.time)) throw new Error(`${where}: time must be HH:MM`);
    if (!Array.isArray(j.days) || j.days.length === 0 || !j.days.every((d: any) => WEEKDAYS.includes(d))) {
      throw new Error(`${where}: days must be a non-empty list of ${WEEKDAYS.join("/")}`);
    }
    if (typeof j.timezone !== "string" || !isValidTimeZone(j.timezone)) throw new Error(`${where}: bad timezone`);
    if (typeof j.prompt !== "string" || !j.prompt.trim()) throw new Error(`${where}: prompt is required`);
    if (typeof j.title !== "string" || !j.title.trim()) throw new Error(`${where}: title is required`);
    if (j.model !== undefined && !["opus", "sonnet", "haiku"].includes(j.model)) throw new Error(`${where}: bad model`);
    if (j.enabled !== undefined && typeof j.enabled !== "boolean") throw new Error(`${where}: enabled must be true/false`);
    return {
      name: j.name, channel: j.channel.toLowerCase(), time: j.time, days: j.days, timezone: j.timezone,
      prompt: j.prompt, title: j.title, model: j.model, enabled: j.enabled,
    };
  });
}

export function loadSchedules(file: string): ScheduledJob[] {
  if (!fs.existsSync(file)) return [];
  return parseSchedules(JSON.parse(fs.readFileSync(file, "utf8")));
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface ZonedNow {
  /** "2026-12-10" */
  ymd: string;
  weekday: Weekday;
  /** Minutes since local midnight. */
  minutes: number;
  /** "Thursday 10 December 2026" */
  long: string;
}

export function zonedNow(now: Date, timeZone: string): ZonedNow {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(now).map((p) => [p.type, p.value])
  );
  const long = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric",
  }).format(now).replace(",", "");
  return {
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: String(parts.weekday).toLowerCase().slice(0, 3) as Weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    long,
  };
}

/** Jobs that should fire now and haven't run today (local to each job's zone). */
export function dueJobs(
  jobs: ScheduledJob[],
  now: Date,
  lastRun: (name: string) => string | undefined,
  graceMinutes = GRACE_MINUTES
): { job: ScheduledJob; local: ZonedNow }[] {
  const due: { job: ScheduledJob; local: ZonedNow }[] = [];
  for (const job of jobs) {
    if (job.enabled === false) continue;
    const local = zonedNow(now, job.timezone);
    if (!job.days.includes(local.weekday)) continue;
    const [h, m] = job.time.split(":").map(Number);
    const late = local.minutes - (h! * 60 + m!);
    if (late < 0 || late > graceMinutes) continue;
    if (lastRun(job.name) === local.ymd) continue;
    due.push({ job, local });
  }
  return due;
}

export function fillTemplate(text: string, local: ZonedNow): string {
  return text.replaceAll("{date}", local.long);
}

export interface ScheduleStore {
  getLastScheduledRun(name: string): string | undefined;
  setLastScheduledRun(name: string, ymd: string): void;
}

/** Fires due jobs. `fire` should resolve once the run has been handed off. */
export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private running = new Set<string>();

  constructor(
    private jobs: ScheduledJob[],
    private store: ScheduleStore,
    private fire: (job: ScheduledJob, prompt: string, title: string) => Promise<void>,
    private now: () => Date = () => new Date()
  ) {}

  start(intervalMs = 30_000): void {
    if (this.jobs.length === 0) return;
    for (const j of this.jobs) {
      console.log(`Scheduler: "${j.name}" in #${j.channel} at ${j.time} ${j.timezone} on ${j.days.join(",")}${j.enabled === false ? " (disabled)" : ""}`);
    }
    this.tick();
    this.timer = setInterval(() => this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One check; exposed for tests. */
  async tick(): Promise<void> {
    const due = dueJobs(this.jobs, this.now(), (n) => this.store.getLastScheduledRun(n));
    for (const { job, local } of due) {
      if (this.running.has(job.name)) continue;
      this.running.add(job.name);
      // Record first: a job that fails is reported in Discord, not retried
      // every 30 seconds.
      this.store.setLastScheduledRun(job.name, local.ymd);
      console.log(`Scheduler: running "${job.name}" for ${local.ymd}`);
      try {
        await this.fire(job, fillTemplate(job.prompt, local), fillTemplate(job.title, local));
      } catch (error) {
        console.error(`Scheduler: "${job.name}" failed to start:`, error);
      } finally {
        this.running.delete(job.name);
      }
    }
  }
}
