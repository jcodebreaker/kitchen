// Small helpers the job verbs share.
import { diffSize } from "../git.ts";

export const fence = (s: string) => {
  let f = "~~~~";
  while (s.includes(f)) f += "~";
  return f;
};

/** `s` between fences long enough that nothing in it closes them. */
export const fenced = (s: string) => `${fence(s)}\n${s}\n${fence(s)}`;

/** An error's first line, as the lines Kitchen says quote it. */
export const firstLine = (e: unknown) => (e as Error).message.split("\n")[0];

/** The files `base...head` changes, for the Report; undefined when git can't say. */
export const diffFiles = async (repo: string, base: string, head: string) => (await diffSize(repo, base, head).catch(() => null))?.files;

/** The job's app stopped, if one runs (best effort). */
export async function stopApp(repo: string, id: string): Promise<void> {
  await (await import("../../qa/app.ts")).appDown(repo, id).catch(() => {});
}
