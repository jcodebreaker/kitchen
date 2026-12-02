// The reference change of each part of the bench's large tickets (bench/large.ts), for the `--dry` stand-in: a work
// stream or a slice commits its part (`<key>#<n>`), one builder all of them (`<key>`). Like dry/ref.mjs, each edit is
// anchored on the fixture's text and idempotent, so parts land in any order and a join or a catch-up may apply one again.
import fs from "node:fs";
import path from "node:path";

function replace(dir, file, from, to) {
  const f = path.join(dir, file);
  const text = fs.readFileSync(f, "utf8");
  if (text.includes(to)) return;
  if (!text.includes(from)) throw new Error(`${file}: anchor not found: ${from.slice(0, 60)}`);
  fs.writeFileSync(f, text.replace(from, to));
}
const before = (dir, file, anchor, text) => replace(dir, file, anchor, `${text}${anchor}`);
const after = (dir, file, anchor, text) => replace(dir, file, anchor, `${anchor}${text}`);
/** A new file of the part's own, written whole (the same text again changes nothing). */
const own = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const NOT_FOUND = '  json(res, 404, { error: "not found" });\n}';
const IMPORTS = 'import { openStore } from "./lib/store.js";\n';
const DB = "const db = store.data;\n";

const RESERVATIONS_JS = `// Reservations: a member queues for a book that has no copy free. Pure over the store's data \`db\`.
import { availableCopies, HttpError } from "./loans.js";

const byId = (a, b) => a.id - b.id;

export function reserve(db, book, member, on, id) {
  if (availableCopies(book, db.loans) > 0) throw new HttpError(409, \`a copy of "\${book.title}" is free: borrow it\`);
  if (db.loans.some((l) => l.book_id === book.id && l.member === member.id && !l.returned_at)) throw new HttpError(409, \`you already have "\${book.title}"\`);
  if (db.reservations.some((r) => r.book_id === book.id && r.member === member.id)) throw new HttpError(409, \`you already reserved "\${book.title}"\`);
  const r = { id, book_id: book.id, member: member.id, created_at: on };
  db.reservations.push(r);
  return r;
}

export function cancel(db, id, member) {
  const i = db.reservations.findIndex((r) => r.id === id && r.member === member.id);
  if (i < 0) throw new HttpError(404, "reservation not found");
  db.reservations.splice(i, 1);
}

export const mine = (db, member) => db.reservations.filter((r) => r.member === member.id).sort(byId);

export function fulfil(db, book, member) {
  const i = db.reservations.findIndex((r) => r.book_id === book.id && r.member === member.id);
  if (i >= 0) db.reservations.splice(i, 1);
}
`;

const REPORTS_JS = `// Librarian reports: figures over the whole library. Pure over the store's data \`db\` and today \`on\`.
const overdue = (l, on) => !l.returned_at && l.due_at < on;

export const summary = (db, on) => ({
  books: db.books.length,
  copies: db.books.reduce((a, b) => a + b.copies, 0),
  members: db.members.length,
  on_loan: db.loans.filter((l) => !l.returned_at).length,
  overdue: db.loans.filter((l) => overdue(l, on)).length,
});

export const popular = (db, limit) =>
  db.books
    .map((b) => ({ id: b.id, title: b.title, author: b.author, loans: db.loans.filter((l) => l.book_id === b.id).length }))
    .sort((a, b) => b.loans - a.loans || a.id - b.id)
    .slice(0, limit);

export const members = (db, on) =>
  db.members.map((m) => {
    const ls = db.loans.filter((l) => l.member === m.id);
    return { id: m.id, name: m.name, on_loan: ls.filter((l) => !l.returned_at).length, overdue: ls.filter((l) => overdue(l, on)).length, returned: ls.filter((l) => l.returned_at).length };
  });
`;

const FINES_JS = `// Late fines: 25 cents a day for a book returned after its due date. Pure over the store's data \`db\`.
import { HttpError } from "./loans.js";

export const CENTS_PER_DAY = 25;
export const MAX_OWED = 500;
const days = (from, to) => Math.round((Date.parse(\`\${to}T00:00:00Z\`) - Date.parse(\`\${from}T00:00:00Z\`)) / 86400000);

export function finesOf(db, member) {
  const fines = db.loans
    .filter((l) => l.member === member.id && l.returned_at && l.returned_at > l.due_at)
    .map((l) => {
      const late = days(l.due_at, l.returned_at);
      return { loan_id: l.id, title: db.books.find((b) => b.id === l.book_id)?.title ?? null, days_late: late, cents: late * CENTS_PER_DAY };
    });
  const paid = db.payments.filter((p) => p.member === member.id).reduce((a, p) => a + p.cents, 0);
  return { owed: Math.max(0, fines.reduce((a, f) => a + f.cents, 0) - paid), paid, fines };
}

export function checkFines(db, member) {
  const { owed } = finesOf(db, member);
  if (owed >= MAX_OWED) throw new HttpError(409, \`you owe \${(owed / 100).toFixed(2)} in late fines: pay them before borrowing\`);
}

export function pay(db, member, cents, on) {
  if (!Number.isInteger(cents) || cents < 1) throw new HttpError(400, "cents must be a positive whole number");
  const { owed } = finesOf(db, member);
  if (cents > owed) throw new HttpError(409, \`\${member.id} owes \${owed} cents\`);
  db.payments.push({ member: member.id, cents, at: on });
  return finesOf(db, member);
}
`;

const parts = {
  "reservations#1": (dir) => {
    after(dir, "server.js", IMPORTS, 'import { cancel, fulfil, mine, reserve } from "./lib/reservations.js";\n');
    after(dir, "server.js", DB, "db.reservations ??= [];\n");
    replace(dir, "server.js", "checkBorrow(book, member, db.loans);", "checkBorrow(book, member, db.loans, db.reservations);");
    replace(dir, "server.js", "  db.loans.push(loan);\n  store.save();", "  db.loans.push(loan);\n  fulfil(db, book, member);\n  store.save();");
    before(
      dir,
      "server.js",
      NOT_FOUND,
      '  const rsv = path.match(/^\\/books\\/(\\d+)\\/reservations$/);\n  if (rsv && method === "POST") {\n    const b = findBook(Number(rsv[1]));\n    if (!b) throw new HttpError(404, "book not found");\n    const r = reserve(db, b, member, today(), store.nextId(db.reservations));\n    store.save();\n    return json(res, 201, r);\n  }\n  if (path === "/reservations" && method === "GET") return json(res, 200, mine(db, member).map((r) => ({ ...r, title: findBook(r.book_id)?.title ?? null })));\n  const rsvId = path.match(/^\\/reservations\\/(\\d+)$/);\n  if (rsvId && method === "DELETE") {\n    cancel(db, Number(rsvId[1]), member);\n    store.save();\n    res.writeHead(204);\n    return res.end();\n  }\n\n',
    );
  },
  "reservations#2": (dir) => own(dir, "lib/reservations.js", RESERVATIONS_JS),
  "reservations#3": (dir) => {
    replace(dir, "lib/loans.js", "export function checkBorrow(book, member, loans) {", "export function checkBorrow(book, member, loans, reservations = []) {");
    replace(
      dir,
      "lib/loans.js",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own code, as text
      '  if (availableCopies(book, loans) === 0) throw new HttpError(409, `no copy of "${book.title}" is available`);\n}',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own code, as text
      '  if (availableCopies(book, loans) === 0) throw new HttpError(409, `no copy of "${book.title}" is available`);\n  const line = reservations.filter((r) => r.book_id === book.id).sort((a, b) => a.id - b.id);\n  const place = line.findIndex((r) => r.member === member.id);\n  if (line.length && (place < 0 || place >= availableCopies(book, loans))) throw new HttpError(409, `"${book.title}" is held for a member who reserved it`);\n}',
    );
  },
  "reports#1": (dir) => {
    after(dir, "server.js", IMPORTS, 'import { members as memberReport, popular, summary } from "./lib/reports.js";\n');
    before(
      dir,
      "server.js",
      NOT_FOUND,
      '  if (path.startsWith("/reports/") && method === "GET") {\n    if (member.role !== "librarian") throw new HttpError(403, "only librarians can see reports");\n    if (path === "/reports/summary") return json(res, 200, summary(db, today()));\n    if (path === "/reports/members") return json(res, 200, memberReport(db, today()));\n    if (path === "/reports/popular") {\n      const raw = url.searchParams.get("limit") ?? "5";\n      if (!/^\\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 20) throw new HttpError(400, "limit must be a whole number from 1 to 20");\n      return json(res, 200, popular(db, Number(raw)));\n    }\n  }\n\n',
    );
  },
  "reports#2": (dir) => own(dir, "lib/reports.js", REPORTS_JS),
  "fines#1": (dir) => {
    after(dir, "server.js", IMPORTS, 'import { checkFines, finesOf, pay } from "./lib/fines.js";\n');
    after(dir, "server.js", DB, "db.payments ??= [];\n");
    before(dir, "server.js", "  const loan = newLoan(store.nextId(db.loans), book, member, today());", "  checkFines(db, member);\n");
    before(
      dir,
      "server.js",
      NOT_FOUND,
      '  if (path === "/members/me/fines" && method === "GET") return json(res, 200, finesOf(db, member));\n  if (path === "/fines/payments" && method === "POST") {\n    if (member.role !== "librarian") throw new HttpError(403, "only librarians record payments");\n    const body = await readBody(req);\n    const who = db.members.find((m) => m.id === body.member);\n    if (!who) throw new HttpError(404, "member not found");\n    const r = pay(db, who, body.cents, today());\n    store.save();\n    return json(res, 201, r);\n  }\n\n',
    );
  },
  "fines#2": (dir) => own(dir, "lib/fines.js", FINES_JS),
};

const whole = (key) => (dir) => {
  for (const [k, f] of Object.entries(parts)) if (k.startsWith(`${key}#`)) f(dir);
};

export const LARGE_REFS = { ...parts, reservations: whole("reservations"), reports: whole("reports"), fines: whole("fines") };
