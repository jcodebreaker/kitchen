// ADR 0045: a message to a running agent, and the fallbacks that leave it to the next lane's brief.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { addMessage, deliveryOf, liveText, markRead, personSaid, readMessages, unreadTo } from "./messages.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-messages-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("ADR 0045: a message reaches a running Claude lane live; no target, an ended target or a Codex lane fall back to the next lane", async () => {
  const dir = fs.mkdtempSync(path.join(root, "job-"));
  const key = "001-x/m2/build/1700000000000";
  const toIt = await addMessage(dir, { kind: "steer", text: "What are you doing?", to: key });
  const plain = await addMessage(dir, { kind: "steer", text: "Keep it small" });
  assert.deepEqual([toIt.to, toIt.via, plain.to, plain.via], [key, "live", undefined, undefined]);
  assert.deepEqual(
    unreadTo(dir, key).map((m) => m.id),
    [toIt.id],
    "only what was sent to that session",
  );
  const working = { key, session: { live: true as const } };
  assert.equal(deliveryOf(toIt, working), "live", "reads this after its current step");
  assert.equal(deliveryOf(plain, working), "next", "no target");
  assert.equal(deliveryOf(toIt, { key, session: { live: true as const, ended: "2026-12-01T10:00:00Z" } }), "next", "its session ended");
  assert.equal(deliveryOf(toIt, { key, session: {} }), "next", "no live input (Codex), or its stdin closed");
  assert.equal(deliveryOf(toIt, { key: "001-x/m3/qa/1700000001000", session: { live: true as const } }), "next", "another lane works now");
  assert.equal(deliveryOf(toIt, null), "next");
  await markRead(dir, [toIt.id], "build agent", "live");
  const [read] = readMessages(dir);
  assert.deepEqual([read.status, read.by, read.via], ["read", "build agent", "live"]);
  assert.equal(deliveryOf(read, working), "read");
  assert.deepEqual(unreadTo(dir, key), []);
});

test("ADR 0045 §4: later lanes read every steer as the person's instruction within the ticket; the live frame keeps the lane's last line", () => {
  const said = personSaid([
    { kind: "steer", text: "Don't touch the login page", at: "2026-12-01T10:00:00Z" },
    { kind: "answer", text: "CSV, librarians only", at: "2026-12-01T10:01:00Z" },
  ]);
  assert.match(said, /^## What the person told this job's agents/);
  assert.match(said, /> Don't touch the login page/);
  assert.match(said, /don't fail or block it/);
  assert.match(said, /new ticket/);
  assert.ok(!said.includes("CSV"), "answers are the ticket's clarifications, not steers");
  assert.equal(personSaid([]), "");
  const t = liveText("Also add dark mode\nplease");
  assert.match(t, /> Also add dark mode\n> please$/);
  assert.match(t, /new ticket/);
  assert.match(t, /one line your role asks for/);
});
