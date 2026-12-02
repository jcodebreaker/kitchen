// ADR 0046: a job's notes, .kitchen/jobs/<id>/notes.jsonl, one line per note: who wrote it, what, when. Sous-chef
// leaves one for everything it does on a job (a restart, a direction, a ticket filed for a wider steer) and for every
// question it asks the person (`ask`). The dashboard shows them on the job's step path. Appended, never rewritten.
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../lock.ts";

/** The longest note, in characters. */
export const MAX_NOTE = 2000;

export type Note = {
  id: string;
  /** Who wrote it: Sous-chef, or a person's own note. */
  who: "sous-chef" | "you";
  what: string;
  at: string;
  /** A question for the person: open until they answer it (a message to Sous-chef) or Sous-chef writes on after it. */
  ask?: true;
};

export const notesFile = (jobDir: string) => path.join(jobDir, "notes.jsonl");

export function readNotes(jobDir: string): Note[] {
  let text = "";
  try {
    text = fs.readFileSync(notesFile(jobDir), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l) as Note];
    } catch {
      return []; // a torn line is skipped
    }
  });
}

export async function addNote(jobDir: string, n: { who: Note["who"]; what: string; ask?: boolean; now?: Date }): Promise<Note> {
  const what = n.what.replace(/\r\n?/g, "\n").trim();
  if (!what) throw new Error("a note says something");
  if (what.length > MAX_NOTE) throw new Error(`a note is at most ${MAX_NOTE} characters (this one is ${what.length})`);
  return withFileLock(path.join(jobDir, "notes.lock"), async () => {
    const note: Note = {
      id: `n${readNotes(jobDir).length + 1}`,
      who: n.who,
      what,
      at: (n.now ?? new Date()).toISOString(),
      ...(n.ask ? { ask: true as const } : {}),
    };
    fs.appendFileSync(notesFile(jobDir), `${JSON.stringify(note)}\n`);
    return note;
  });
}

/**
 * Pure, ADR 0046: Sous-chef's question still waiting for the person: its last `ask` note, unless a message on the job's
 * thread (`answers`: when each was sent) or another note of Sous-chef's came after it. Null when none is open.
 */
export function openAsk(notes: Note[], answers: string[]): Note | null {
  const ask = [...notes].reverse().find((n) => n.ask && n.who === "sous-chef");
  if (!ask) return null;
  if (notes.some((n) => n.who === "sous-chef" && !n.ask && n.at > ask.at)) return null;
  if (answers.some((at) => at > ask.at)) return null;
  return ask;
}
