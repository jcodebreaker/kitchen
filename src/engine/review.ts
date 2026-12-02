// What review leaves: rounds/<n>/review.json, and the blocking findings later rounds' QA must show fixed (ADR 0044).
import fs from "node:fs";
import path from "node:path";
import { readJobAt, roundDir } from "./store.ts";

export const reviewFile = (jobDir: string, round: number) => path.join(roundDir(jobDir, round), "review.json");
export type Finding = { id: string; blocks: boolean; at?: string; category?: string; why: string };
export type Review = { verdict: "PASS" | "BLOCKING"; findings: Finding[]; summary: string };

/** Pure apart from the read: the review, or why it is refused. It blocks exactly when a finding does. */
export function readReview(jobDir: string, round: number): Review | { refused: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(reviewFile(jobDir, round), "utf8"));
  } catch (e) {
    return { refused: `no readable ${path.relative(jobDir, reviewFile(jobDir, round))}: ${(e as Error).message.split("\n")[0]}` };
  }
  const v = raw as { findings?: unknown; summary?: unknown };
  if (!Array.isArray(v.findings)) return { refused: "review.json needs a findings array (empty when there are none)" };
  const findings: Finding[] = (v.findings as Record<string, unknown>[]).map((f, i) => ({
    id: String(f?.id ?? `F${i + 1}`),
    blocks: f?.blocks === true,
    ...(f?.at ? { at: String(f.at) } : {}),
    ...(f?.category ? { category: String(f.category) } : {}),
    why: String(f?.why ?? ""),
  }));
  if (findings.some((f) => f.blocks && !f.why.trim())) return { refused: "a blocking finding needs a why" };
  return { verdict: findings.some((f) => f.blocks) ? "BLOCKING" : "PASS", findings, summary: String(v.summary ?? "") };
}

/** ADR 0044: an earlier review's blocking finding, as the QA row `id` that must show it fixed. */
export type ReviewCheck = { id: string; round: number; at?: string; why: string };
/**
 * ADR 0044: every blocking finding of every review before `round`, read from the review.json files (nothing stored),
 * as `RV<round>-<finding id>`, less those the person overruled (ADR 0046). The list only grows. A finding that blocks again under its old RV id stays one check;
 * two in one review that read as the same id get a suffix (`RV1-F1-2`).
 */
export function reviewChecks(jobDir: string, round: number): ReviewCheck[] {
  const out = new Map<string, ReviewCheck>();
  // ADR 0046 §4: a finding the person overruled is no check any more.
  let overruled = new Set<string>();
  try {
    overruled = new Set((readJobAt(jobDir).overruled ?? []).map((o) => o.finding));
  } catch {}
  for (let r = 1; r < round; r++) {
    const rv = readReview(jobDir, r);
    if (!("findings" in rv) || rv.verdict !== "BLOCKING") continue;
    const mine = new Set<string>();
    for (const f of rv.findings.filter((x) => x.blocks)) {
      const fid =
        f.id
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "F";
      const base = /^RV\d+-/.test(fid) ? fid : `RV${r}-${fid}`;
      let id = base;
      for (let k = 2; mine.has(id); k++) id = `${base}-${k}`;
      mine.add(id);
      out.set(id, { id, round: out.get(id)?.round ?? r, ...(f.at ? { at: f.at } : {}), why: f.why });
    }
  }
  return [...out.values()].filter((c) => !overruled.has(c.id));
}
