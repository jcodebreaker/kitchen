// ADR 0046 §6: reaching the person. When a job goes to needs-human or needs-info, is held at Ready for them (heldFor), or
// Sous-chef asks a question, Kitchen
// code (not Sous-chef) sends a desktop notification: `osascript` on macOS, `notify-send` on Linux when it is there,
// otherwise nothing. Only that job waits; one reminder follows after 30 minutes if the same wait is still unanswered.
// Each job keeps what it was told about in .kitchen/jobs/<id>/notify.json: the wait's key, when, and the reminder.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { heldFor, type Job, WAITING } from "../engine/machine.ts";
import { readMessages } from "../engine/messages.ts";
import { openAsk, readNotes } from "../engine/notes.ts";
import { numOf } from "../engine/refine.ts";
import { jobDirOf, listJobs, writeAtomic } from "../engine/store.ts";

/** How long a wait goes unanswered before its one reminder. */
export const REMIND_AFTER_MS = 30 * 60_000;

export type Told = { key: string; at: string; reminded?: string };
const toldFile = (jobDir: string) => path.join(jobDir, "notify.json");

export function readTold(jobDir: string): Told | null {
  try {
    return JSON.parse(fs.readFileSync(toldFile(jobDir), "utf8")) as Told;
  } catch {
    return null;
  }
}

/** A job as far as its wait on the person goes. */
export type Waiting = Pick<Job, "id" | "stage" | "moves" | "pausedReason" | "title" | "held" | "merged" | "mergeWait">;

/**
 * Pure: what the job waits on the person for now, as a key that changes with each new wait (a move, a new question),
 * with the words to say; null when it waits on nothing. Sous-chef's open question first: it is the newest ask.
 */
export function waitOf(j: Waiting, ask: { id: string; what: string } | null): { key: string; text: string } | null {
  if (ask) return { key: `ask:${ask.id}`, text: ask.what };
  if (j.stage === "needs-human" || j.stage === "needs-info")
    return { key: `${j.stage}:m${j.moves}`, text: j.pausedReason ?? (j.stage === "needs-info" ? "intake has a question" : "it needs you") };
  const held = heldFor(j);
  if (held) return { key: `held:m${j.moves}:${held}`, text: `waits at Ready: ${held}` };
  return null;
}

/** Pure: the reminder is due: the same wait, told at least REMIND_AFTER_MS ago, and not reminded yet. */
export function reminderDue(told: Told | null, key: string | null, now: number): boolean {
  return !!told && !!key && told.key === key && !told.reminded && now - Date.parse(told.at) >= REMIND_AFTER_MS;
}

/** Pure: the argv that shows a desktop notification on this platform, or null (none is available). */
export function notifyCommand(
  title: string,
  body: string,
  platform: NodeJS.Platform = process.platform,
  has: (bin: string) => boolean = onPath,
): string[] | null {
  const q = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replace(/\s+/g, " ").slice(0, 240)}"`;
  if (platform === "darwin") return ["osascript", "-e", `display notification ${q(body)} with title ${q(title)}`];
  if (platform === "linux" && has("notify-send")) return ["notify-send", "--app-name=Kitchen", title, body];
  return null;
}

function onPath(bin: string): boolean {
  try {
    return spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** Shows it, fire and forget. Never in tests, nor where the person turned it off (KITCHEN_NO_NOTIFY=1). */
export function desktopNotify(title: string, body: string): void {
  if (process.env.VITEST || process.env.KITCHEN_NO_NOTIFY === "1") return;
  const argv = notifyCommand(title, body);
  if (!argv) return;
  try {
    const c = spawn(argv[0], argv.slice(1), { stdio: "ignore", detached: true });
    c.on("error", () => {});
    c.unref();
  } catch {}
}

const titleOf = (repo: string) => `Kitchen · ${path.basename(repo)} needs you`;
const bodyOf = (j: Pick<Job, "id" | "title">, text: string) => `${numOf(j.id)} · ${j.title}: ${text.split("\n")[0]}`;

/**
 * The job's open Sous-chef question, from its notes and the job's thread: any message after it closes it (the person's
 * answer to Sous-chef, their answer to the job, or the answer Sous-chef filed for them with kitchen feedback).
 */
export function askOf(jobDir: string) {
  return openAsk(
    readNotes(jobDir),
    readMessages(jobDir).map((m) => m.at),
  );
}

/** A new wait on the person: tell them now, and remember it for the reminder. Best effort: never fails its caller. */
export function tellPerson(repo: string, j: Waiting, now = new Date()): void {
  try {
    const dir = jobDirOf(repo, j.id);
    const w = waitOf(j, askOf(dir));
    if (!w || readTold(dir)?.key === w.key) return;
    writeAtomic(toldFile(dir), JSON.stringify({ key: w.key, at: now.toISOString() } satisfies Told));
    desktopNotify(titleOf(repo), bodyOf(j, w.text));
  } catch {}
}

/** Each job of `repo` still waiting on the same thing 30 minutes after it was told: its one reminder. The lines said. */
export function remind(repo: string, now = Date.now()): string[] {
  const said: string[] = [];
  for (const j of listJobs(repo)) {
    if (j.archived || (!WAITING.includes(j.stage) && !heldFor(j) && !fs.existsSync(path.join(jobDirOf(repo, j.id), "notes.jsonl")))) continue;
    const dir = jobDirOf(repo, j.id);
    const told = readTold(dir);
    const w = waitOf(j, askOf(dir));
    if (!reminderDue(told, w?.key ?? null, now) || !told || !w) continue;
    writeAtomic(toldFile(dir), JSON.stringify({ ...told, reminded: new Date(now).toISOString() } satisfies Told));
    desktopNotify(titleOf(repo), `Still waiting · ${bodyOf(j, w.text)}`);
    said.push(`${j.id}  reminded you: ${w.text.split("\n")[0]}`);
  }
  return said;
}
