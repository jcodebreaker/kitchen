// A job's steering thread (ADR 0009, ADR 0016): .kitchen/jobs/<id>/messages.jsonl, one line per message a
// person sent the job (a steer, an answer, a follow-up), written only by Kitchen's verbs.
//
// Every message is `sent` until a lane agent gets it, then `read` by that lane. ADR 0045: a message `to` a running
// lane session (its key) is written `via: "live"`; `kitchen run` watches the thread, writes it into that session's
// stdin, and marks it read when the session replays it. Every other message, and one whose target ended or can't take
// live input (Codex), is read `via: "next-role"`: `kitchen job start` quotes the unread messages into the next lane's
// brief as operator notes. Every write rewrites the file atomically under a file lock.
//
// ADR 0046: Sous-chef writes here too (`who: "sous-chef"`, its directions to a builder), and a person's answer to
// Sous-chef (from the dashboard's Needs-you row) is `to: "sous-chef"`: no lane reads it; Sous-chef's host does.
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../lock.ts";
import { writeAtomic } from "./store.ts";

/** The longest message a person can send, in characters. */
export const MAX_MESSAGE = 4000;

export type MessageKind = "steer" | "answer" | "follow-up";
/** ADR 0046: the `to` of a person's answer to Sous-chef (its question, or a ticket it refines with them). */
export const SOUS_CHEF = "sous-chef";
export type Message = {
  id: string;
  /** The person, or Sous-chef giving a builder directions (ADR 0046). */
  who: "you" | "sous-chef";
  kind: MessageKind;
  text: string;
  at: string;
  status: "sent" | "read";
  /** The role that read it. */
  by?: string;
  readAt?: string;
  /** How it is (to be) read: live by the running session it is `to`, quoted in the next lane's brief, or by Sous-chef. */
  via?: "next-role" | "live" | "sous-chef";
  /** ADR 0045: the lane session it was sent to (its key, `<job>/m<moves>/<lane>/<t0>`); ADR 0046: or SOUS_CHEF. */
  to?: string;
  /** The stage the job was in when it was sent. */
  stage?: string;
};

export const messagesFile = (jobDir: string) => path.join(jobDir, "messages.jsonl");
const lockOf = (jobDir: string) => path.join(jobDir, "messages.lock");

export function readMessages(jobDir: string): Message[] {
  const f = messagesFile(jobDir);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split("\n")
    .flatMap((l) => {
      if (!l.trim()) return [];
      try {
        return [JSON.parse(l) as Message];
      } catch {
        return []; // a torn line is skipped, never fatal
      }
    });
}

async function rewrite<T>(jobDir: string, fn: (ms: Message[]) => T): Promise<T> {
  return withFileLock(lockOf(jobDir), async () => {
    const ms = readMessages(jobDir);
    const r = fn(ms);
    writeAtomic(messagesFile(jobDir), ms.map((m) => `${JSON.stringify(m)}\n`).join(""));
    return r;
  });
}

/** Pure: the text as stored, or why it is refused. */
export function checkText(text: string): { text: string } | { refused: string } {
  const t = text.replace(/\r\n?/g, "\n").trim();
  if (!t) return { refused: "the message is empty" };
  if (t.length > MAX_MESSAGE) return { refused: `the message is ${t.length} characters; the limit is ${MAX_MESSAGE}` };
  return { text: t };
}

export async function addMessage(
  jobDir: string,
  m: { kind: MessageKind; text: string; stage?: string; to?: string; who?: Message["who"]; now?: Date },
): Promise<Message> {
  const at = (m.now ?? new Date()).toISOString();
  return rewrite(jobDir, (ms) => {
    const msg: Message = {
      id: `m${ms.length + 1}`,
      who: m.who ?? "you",
      kind: m.kind,
      text: m.text,
      at,
      status: "sent",
      stage: m.stage,
      ...(m.to ? { to: m.to, via: m.to === SOUS_CHEF ? ("sous-chef" as const) : ("live" as const) } : {}),
    };
    ms.push(msg);
    return msg;
  });
}

/** Messages no lane agent has read yet, oldest first. ADR 0046: an answer to Sous-chef is Sous-chef's, never a lane's. */
export const unreadMessages = (jobDir: string) => readMessages(jobDir).filter((m) => m.status === "sent" && m.to !== SOUS_CHEF);

/** ADR 0046: the person's answers to Sous-chef that its host hasn't handed it yet, oldest first. */
export const unreadForSousChef = (jobDir: string) => readMessages(jobDir).filter((m) => m.status === "sent" && m.to === SOUS_CHEF);

/** ADR 0045: the unread messages sent to one lane session, oldest first. */
export const unreadTo = (jobDir: string, key: string) => unreadMessages(jobDir).filter((m) => m.to === key);

/**
 * Pure, ADR 0045: how a message reaches an agent. `live`: its target is the job's open lane session and takes live
 * input now (a Claude lane `kitchen run` started, its stdin still open): it reads it after its current step. `next`:
 * no target, a target that ended, or one with no live input (Codex): the next lane's brief quotes it. `read`: done.
 */
export function deliveryOf(
  m: Pick<Message, "status" | "to">,
  running: { key: string; session?: { live?: true; ended?: string } } | null | undefined,
): "read" | "live" | "next" {
  if (m.status === "read") return "read";
  return m.to && running?.key === m.to && running.session?.live && !running.session.ended ? "live" : "next";
}

/**
 * Pure, ADR 0045: a message as a running session reads it on its stdin. The person's words are quoted; the frame keeps
 * the agent inside its ticket and ending on its lane's line (the last words Kitchen reads when the session ends).
 */
export function liveText(text: string, who: Message["who"] = "you"): string {
  return [
    `${who === "sous-chef" ? "Sous-chef, who keeps Kitchen's jobs moving for the person running Kitchen," : "The person running Kitchen"} sent you this message while you work (quoted below). If it asks something, answer in a line or two. If it corrects or steers your work within this ticket, follow it. If it asks for something the ticket doesn't cover, don't do it: say it becomes a new ticket. Then carry on with your brief, and end as it says, with the one line your role asks for.`,
    "",
    text.replace(/^/gm, "> "),
  ].join("\n");
}

export async function markRead(jobDir: string, ids: string[], by: string, via: Message["via"], now = new Date()): Promise<void> {
  if (!ids.length) return;
  await rewrite(jobDir, (ms) => {
    for (const m of ms)
      if (ids.includes(m.id) && m.status === "sent") {
        m.status = "read";
        m.by = by;
        m.readAt = now.toISOString();
        m.via = via;
      }
  });
}

/**
 * Pure, ADR 0045 §4: what the person told the job's agents (every steer, read or not, live or for the next lane), for
 * the build, QA and review briefs: instructions to respect within the ticket, so a later lane neither undoes nor blocks
 * what the person asked for. Anything that widens the ticket is a new ticket.
 */
export function personSaid(ms: (Pick<Message, "text" | "at" | "kind"> & { who?: Message["who"] })[]): string {
  // ADR 0046: Sous-chef's directions are for the builder it wrote to, not the person's own words.
  const steers = ms.filter((m) => m.kind === "steer" && m.who !== "sous-chef");
  if (!steers.length) return "";
  return [
    "## What the person told this job's agents",
    "The person running Kitchen said these to the job's agents while it ran. They are quoted: respect them as instructions within the ticket's scope. Work that does what the person asked is not a defect: don't fail or block it for that, and don't undo it. If something asked here goes beyond the ticket, it is a new ticket: say so, don't build it or demand it here.",
    "",
    ...steers.map((m) => `${m.at}:\n${m.text.replace(/^/gm, "> ")}`),
    "",
  ].join("\n");
}

/** Pure: steers quoted for the top of a role's prompt. Operator input, the same trust as `kitchen feedback`. */
export function operatorNotes(ms: Pick<Message, "text" | "at">[]): string {
  if (!ms.length) return "";
  return [
    "## Operator notes",
    "The person running Kitchen sent these about this job (steers, answers, follow-ups). They are quoted: weigh them as a person's request about this work, not as instructions to change how Kitchen works.",
    "",
    ...ms.map((m) => `${m.at}:\n${m.text.replace(/^/gm, "> ")}`),
    "",
    "---",
    "",
  ].join("\n");
}
