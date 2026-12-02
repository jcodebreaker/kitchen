// What intake leaves: .kitchen/jobs/<id>/intake.md. Pure parsers, and the reads of it everyone else makes (the
// criteria, the changes on purpose, what was left out).
import fs from "node:fs";
import path from "node:path";
import { EXPLORE_MINUTES, KINDS, type Kind, REFINE_REASONS, type RefineReason, type Risk } from "./machine.ts";

export const CHECK_KINDS = ["page", "http", "test", "cmd"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
/** ADR 0031 §4: `given`: the state the claim needs (`· given: <state>`), which QA shows held before checking it. */
export type Criterion = { id: string; text: string; check: CheckKind; given?: string };

export type Intake =
  | {
      decision: "ACCEPT";
      title: string | null;
      kind: Kind;
      risk: Risk;
      surfaces: ("ui" | "security")[];
      files: string[];
      after: string[];
      /** Behaviour this ticket changes on purpose, as `<feature>/<sub-feature>` of the verify map (ADR 0017 §4). */
      changes: string[];
      criteria: Criterion[];
      /** ADR 0020: later slices of a ticket split with its author (`## Later slices`); Kitchen files each as a ticket. */
      slices: string[];
      /** ADR 0028: a check that explores (`EXPLORE: <minutes>`): QA drives freely that long and reports findings. */
      explore?: number;
      /** ADR 0028 amendment: `KEEP: no`: built only to verify now, never merged unless promoted. Default true; a check has none. */
      keep: boolean;
    }
  | { decision: "NEEDS-INFO"; question: string; title: string | null }
  /** ADR 0020: the ticket is refined with its author before it is built. `items`: the readings, slices or gaps. */
  | { decision: "REFINE"; reason: RefineReason; items: string[]; title: string | null }
  | { decision: "REJECT"; reason: string; title: string | null };

const header = (text: string, k: string) => new RegExp(`^${k}:[ \\t]*(.*)$`, "mi").exec(text)?.[1].trim() ?? "";
/** Pure: a header's comma or space separated list, quotes and trailing punctuation off, "none" and "-" dropped. */
export const list = (v: string) =>
  v
    .split(/[,\s]+/)
    .map((x) => x.replace(/^[`'"]+|[`'".;]+$/g, ""))
    .filter((x) => x && !/^(none|-|n\/a)$/i.test(x));

/**
 * Pure: the criteria lines `- C1 (page): what must be true`, in order. ADR 0029 §1, `strict` (intake's own finish):
 * every criterion line (`- C<n> (` or `- C<n>:`) must parse: one kind (any case), text after the colon, a new id;
 * else why not. Nothing is guessed or merged. Lenient (everyone reading an intake already accepted, possibly before
 * this rule): the lines that parse, the first of a repeated id.
 */
export function parseCriteria(text: string, o: { strict?: boolean } = {}): Criterion[] | { refused: string } {
  const out: Criterion[] = [];
  const bad: string[] = [];
  const lines = [...text.matchAll(/^[ \t]*[-*][ \t]*\**[ \t]*(C\d+)\**[ \t]*(?=[(:])(.*)$/gim)];
  let next = Math.max(0, ...lines.map((m) => Number(m[1].slice(1)))) + 1;
  for (const m of lines) {
    const id = m[1].toUpperCase();
    const k = /^\(([^)]*)\)\**[ \t]*(:)?\**[ \t]*(.*)$/.exec(m[2]);
    if (!k) {
      bad.push(`${id} has no kind: write - ${id} (page|http|test|cmd): …`);
      continue;
    }
    const said = k[1].trim();
    const kinds = said
      .toLowerCase()
      .split(/\s*(?:[+,/&|]|\band\b|\bor\b)\s*|\s+/)
      .filter(Boolean);
    const known = kinds.every((x) => (CHECK_KINDS as readonly string[]).includes(x));
    const body = k[3].replace(/^\*+\s*/, "").trim();
    if (kinds.length > 1 && known) {
      const ids = kinds.map((x, i) => `${i ? `C${next++}` : id} (${x})`);
      bad.push(`${id} (${said}): one kind per criterion: split it into ${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`);
    } else if (kinds.length !== 1 || !known) bad.push(`${id} (${said}): the kind is one of page, http, test or cmd: write - ${id} (page|http|test|cmd): …`);
    else if (!k[2]) bad.push(`${id} (${kinds[0]}) needs a colon and what must be true after it: write - ${id} (${kinds[0]}): …`);
    else if (!body) bad.push(`${id} (${kinds[0]}) needs what must be true after the colon: write - ${id} (${kinds[0]}): …`);
    else if (out.some((c) => c.id === id)) bad.push(`${id} is listed twice`);
    else {
      const g = givenOf(body);
      if (!g.text) bad.push(`${id} (${kinds[0]}) needs what must be true before given: write - ${id} (${kinds[0]}): … · given: <state>`);
      else if (g.given === "") bad.push(`${id}: given: names the state the claim needs: write - ${id} (${kinds[0]}): … · given: <state>`);
      else out.push({ id, text: g.text, check: kinds[0] as CheckKind, ...(g.given ? { given: g.given } : {}) });
    }
  }
  return o.strict && bad.length ? { refused: bad.join("; ") } : out;
}

/** Pure, ADR 0031 §4: a criterion's claim as written, its precondition included (briefs, the dashboard, refine). */
export const claimOf = (c: Pick<Criterion, "text" | "given">) => `${c.text}${c.given ? `${GIVEN}${c.given}` : ""}`;

/**
 * Pure, ADR 0031 §4: a criterion's claim and its optional precondition (`<claim> · given: <state>`): only that
 * separator, exactly, at its last occurrence, so a claim's own `;`, `|` or "given:" stays in the claim.
 */
export function givenOf(said: string): { text: string; given?: string } {
  const t = ` ${said.trim()}`;
  const at = t.lastIndexOf(GIVEN);
  if (at < 0) return t.endsWith(GIVEN.trimEnd()) ? { text: t.slice(0, -GIVEN.trimEnd().length).trim(), given: "" } : { text: t.trim() };
  return { text: t.slice(0, at).trim(), given: t.slice(at + GIVEN.length).trim() };
}
const GIVEN = " · given: ";

/**
 * Pure: intake.md, or the reason it can't be used (the intake lane runs again with that reason). `strict` (ADR 0029
 * §1): only when intake's lane finishes; an intake accepted earlier is read leniently, keeping what parses.
 */
export function parseIntake(text: string, o: { strict?: boolean } = {}): Intake | { refused: string } {
  const decision = header(text, "DECISION").toUpperCase();
  const title = header(text, "TITLE") || null;
  if (decision === "NEEDS-INFO") {
    const question = header(text, "QUESTION");
    return question ? { decision, question, title } : { refused: "NEEDS-INFO needs a QUESTION: line" };
  }
  if (decision === "REJECT") return { decision, reason: header(text, "REASON") || "intake rejected it", title };
  if (decision === "REFINE") {
    const said = header(text, "REASON")
      .toLowerCase()
      .replace(/^[`*]+/, "")
      .replace(/^(too|no)[ _]/, "$1-");
    const reason = REFINE_REASONS.find((r) => new RegExp(`^${r}\\b`).test(said));
    if (!reason) return { refused: `REFINE needs REASON: ${REFINE_REASONS.join(" | ")}` };
    const items = refineItems(text);
    if (!items.length) return { refused: "REFINE needs a `## Refine` section with at least one `- ` line: the readings, slices or gaps" };
    return { decision, reason, items, title };
  }
  if (decision !== "ACCEPT") return { refused: `DECISION: is ACCEPT, NEEDS-INFO, REFINE or REJECT (got ${JSON.stringify(decision || "nothing")})` };
  const kind = header(text, "KIND").toLowerCase();
  if (!(KINDS as readonly string[]).includes(kind)) return { refused: "KIND: is feature, bug, ui, chore or check" };
  const check = kind === "check";
  // ADR 0028: a check changes nothing, so its risk is low unless intake says otherwise.
  const risk = header(text, "RISK").toLowerCase() || (check ? "low" : "");
  if (!["low", "medium", "high"].includes(risk)) return { refused: "RISK: is low, medium or high" };
  const surfaces = list(header(text, "SURFACES").toLowerCase()).filter((s): s is "ui" | "security" => s === "ui" || s === "security");
  const criteria = parseCriteria(text, o);
  if ("refused" in criteria) return criteria;
  const explore = check ? exploreOf(text) : undefined;
  if (!criteria.length && explore === undefined)
    return {
      refused: check
        ? "a check needs at least one criterion (`- C1 (page|http|test|cmd): what to check`) or an EXPLORE: <minutes> line"
        : "ACCEPT needs at least one criterion: `- C1 (page|http|test|cmd): what must be true`",
    };
  const after = list(header(text, "AFTER")).flatMap((x) => (/^\d{1,6}$/.test(x) ? [x.padStart(3, "0")] : /^\d{3,}-/.test(x) ? [x.split("-")[0]] : []));
  const changes = list(header(text, "CHANGES")).filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x));
  return {
    decision: "ACCEPT",
    title,
    kind: kind as Kind,
    risk: risk as Risk,
    surfaces,
    files: list(header(text, "FILES")),
    after,
    changes,
    criteria,
    slices: sectionItems(text, "Later slices"),
    ...(explore !== undefined ? { explore } : {}),
    keep: check || !/^(no|false|n)\b/i.test(header(text, "KEEP")),
  };
}

/** Pure: a check's `EXPLORE:` line in minutes (no number: EXPLORE_MINUTES, at most 120), or undefined without one. */
export function exploreOf(text: string): number | undefined {
  const m = /^EXPLORE:[ \t]*(.*)$/im.exec(text);
  if (!m) return undefined;
  const said = m[1].trim();
  if (/^(none|no|-|n\/a)\.?$/i.test(said)) return undefined;
  const n = Number(/\d+/.exec(said)?.[0] ?? EXPLORE_MINUTES);
  return Math.min(120, Math.max(1, n || EXPLORE_MINUTES));
}

/** Pure: the `- ` lines under intake's `## Refine` heading, up to the next heading. */
export const refineItems = (text: string): string[] => sectionItems(text, "Refine");

/** Pure: the `- ` lines under the `## <heading>` section, up to the next heading. */
function sectionItems(text: string, heading: string): string[] {
  const body = new RegExp(`^##[ \\t]+${heading.replace(/ /g, "[ \\t]+")}\\b[^\\n]*\\n([\\s\\S]*?)(?=^#{1,6}[ \\t]|(?![\\s\\S]))`, "im").exec(text)?.[1] ?? "";
  return [...body.matchAll(/^[ \t]*[-*][ \t]+(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean);
}

/** The intake as written (any decision), or null when there is none or it can't be used. */
export function readIntake(jobDir: string): Intake | null {
  try {
    const i = parseIntake(fs.readFileSync(intakeFile(jobDir), "utf8"));
    return "decision" in i ? i : null;
  } catch {
    return null;
  }
}

export const intakeFile = (jobDir: string) => path.join(jobDir, "intake.md");
/** What intake considered and left out (its LEFT OUT: line), or "" when nothing was. */
export function leftOutOf(jobDir: string): string {
  try {
    const v = header(fs.readFileSync(intakeFile(jobDir), "utf8"), "LEFT OUT");
    return /^(nothing|none|-|n\/a)?\.?$/i.test(v) ? "" : v;
  } catch {
    return "";
  }
}
/** The accepted intake's CHANGES: entries (`feature/sub-feature`), or []. */
export function changesOf(jobDir: string): string[] {
  const i = readIntake(jobDir);
  return i?.decision === "ACCEPT" ? i.changes : [];
}
/** The accepted intake's criteria, or [] before intake accepted it. */
export function criteriaOf(jobDir: string): Criterion[] {
  const i = readIntake(jobDir);
  return i?.decision === "ACCEPT" ? i.criteria : [];
}
