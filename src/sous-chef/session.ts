// ADR 0046: Sous-chef's session as the host starts and feeds it: its argv, its role prompt, and the messages it is
// handed (Kitchen's events, the person's lines, a fresh session's primer). Pure but for kitchenCheckout.
import fs from "node:fs";
import path from "node:path";
import type { KitchenEvent } from "./events.ts";

/** Sous-chef's tools: it reads anything and runs Kitchen's verbs; its guard hook decides what it may write. */
export const SOUS_CHEF_TOOLS = ["Bash", "Read", "Glob", "Grep", "Edit", "Write"];
/** Kitchen's own source folder (this build's), and whether it is a git checkout of Kitchen (ADR 0046 §7). */
export const KITCHEN_SOURCE = path.resolve(import.meta.dirname, "..", "..");

export function kitchenCheckout(src = KITCHEN_SOURCE): boolean {
  try {
    return (
      fs.existsSync(path.join(src, ".git")) && (JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")) as { name?: string }).name === "devkitchen"
    );
  } catch {
    return false;
  }
}

/** Pure: the role prompt with this machine's places filled in. */
export function rolePrompt(text: string, o: { bugs: string; source: string; checkout: boolean }): string {
  return text
    .replaceAll("{{bugs}}", o.bugs)
    .replaceAll(
      "{{source}}",
      o.checkout
        ? `Kitchen runs from a git checkout of its own source, ${o.source}: you may fix a Kitchen bug there, on a new branch (sous-chef/<slug>), run its checks, push that branch and open a PR with gh. Never on its current branch, never main, and never merge it: the person does.`
        : "Kitchen runs from an installed package here: you never change Kitchen itself. A Kitchen bug is a bug report, nothing more.",
    );
}

/** Pure: the session's argv. Headless, live input on stdin, the guard hook on every Bash, Edit and Write. */
export function sessionCommand(o: { bin: string[]; model: string; role: string; signIn: Record<string, string>; guard: string }): string[] {
  const settings = {
    ...o.signIn,
    hooks: {
      PreToolUse: [{ matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: `python3 '${o.guard.replace(/'/g, "'\\''")}'` }] }],
    },
  };
  const tools = SOUS_CHEF_TOOLS.join(",");
  return [
    ...o.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--replay-user-messages",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    o.model,
    "--append-system-prompt",
    o.role,
    "--permission-mode",
    "acceptEdits",
    "--tools",
    tools,
    "--setting-sources",
    "project,local",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings),
    "--allowedTools",
    tools,
    "--disallowedTools",
    "Agent,Task",
  ];
}

/** Pure: an event as the session reads it. */
export const eventMessage = (e: KitchenEvent) =>
  [`Kitchen event · ${e.kind} · ${e.at}`, e.text, `repo: ${e.repo}${e.job ? ` · job: ${e.job}` : ""}${e.lane ? ` · lane: ${e.lane}` : ""}`].join("\n");

/** Pure: the first message of a fresh session: where it is, the last events, what still waits on the person. */
export function primer(repos: string[], events: KitchenEvent[], open: string[]): string {
  return [
    "You are starting as Sous-chef in a fresh session (Kitchen's host started you; any earlier session of yours has ended).",
    "",
    "Repos you watch:",
    ...(repos.length
      ? repos.map((r) => `- ${path.basename(r)}: ${r}`)
      : ["- none yet (a repo joins when the person runs kitchen init or kitchen dashboard in it)"]),
    "",
    `The last ${events.length} events, oldest first:`,
    ...(events.length ? events.map((e) => `- ${e.at} ${e.kind}: ${e.text}`) : ["- none"]),
    "",
    "Waiting on the person now:",
    ...(open.length ? open.map((q) => `- ${q}`) : ["- nothing"]),
    "",
    "Greet the person in one short line. Then look (kitchen status --repo <path>) and deal with whatever above still needs doing. From now on each event comes as its own message, and the person may type to you at any time.",
  ].join("\n");
}

/** Pure: a line the person typed, as the session reads it. */
export const typedMessage = (l: string) => `The person, in your terminal:\n${l}`;
