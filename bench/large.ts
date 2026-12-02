// ADR 0047: the bench's large tickets, the ones work streams are for. Each is several hundred lines of a cheap model's
// work across files that split naturally into parts that own their files and meet through a contract written down
// up front. They run with `--large` (or by key with `--tickets`), and each can be run three ways (`--arm`):
//
//   streams  one ticket; intake may split it into work streams (build.streams: on, Kitchen's default)
//   one      one ticket, one builder (build.streams: off)
//   slices   the same parts filed as separate tickets, each after the one it needs (AFTER:, build.streams: off): how a
//            ticket is sliced today. Sequential by nature: a slice builds once the one before it merged
//
// Every arm is judged by the same oracle (bench/oracles/<key>.mjs) on the merged staging. `parts` are the streams the
// `--dry` intake writes (and the slices the slices arm files); dry/large-ref.mjs holds each part's reference change.
import type { Ticket } from "./tickets.ts";

export type Part = { name: string; goal: string; owns: string[]; criteria: string[] };
export type LargeTicket = Ticket & { large: true; parts: Part[]; contract: string };
export const ARMS = ["streams", "one", "slices"] as const;
export type Arm = (typeof ARMS)[number];

const criteriaOf = (cs: string[]) => cs.map((c, i) => `- C${i + 1} (cmd): ${c}`).join("\n");
const files = (ps: Part[]) => ps.flatMap((p) => p.owns).join(", ");

/** What the `--dry` intake writes for a large ticket: the whole ticket's criteria and its work streams. */
const streamsIntake = (ps: Part[], contract: string) =>
  `DECISION: ACCEPT\nKIND: feature\nRISK: medium\nSURFACES: none\nFILES: ${files(ps)}\n\n## Criteria\n${criteriaOf(ps.flatMap((p) => p.criteria))}\n\n## Work streams\n\n${ps
    .map((p) => `### ${p.name}\nGOAL: ${p.goal}\nOWNS: ${p.owns.join(", ")}\n`)
    .join("\n")}\n### Contract\n${contract}\n`;

/**
 * The slices arm files a large ticket's parts in this order, each after the one before: part 1 is always the API that
 * uses the others, so it goes last, and every slice's criteria can be reached once the slices before it merged.
 */
export const sliceOrder = (t: LargeTicket) => [...t.parts.keys()].map((i) => i + 1).sort((a, b) => Number(a === 1) - Number(b === 1));

/**
 * The slices arm: part `n` of a large ticket as a ticket of its own, carrying the contract it shares with the others,
 * after the slice before it (`after`, its job number), as Kitchen files a ticket's later slices (ADR 0020).
 */
export const sliceText = (t: LargeTicket, n: number, after?: string) => {
  const p = t.parts[n - 1];
  return `${p.goal}. This is part ${n} of ${t.parts.length} of a bigger change ("${t.text.split(/[.:]/)[0]}"), each part its own ticket: build only this part (${p.owns.join(", ")}) and code against this contract, word for word:\n\n${t.contract}${after ? `\n\nComes after job ${after}.` : ""}`;
};
/** What the `--dry` intake writes for a slice: this part's files and criteria, one builder, after the slice before it. */
export const sliceIntake = (t: LargeTicket, n: number, after?: string) =>
  `DECISION: ACCEPT\nKIND: feature\nRISK: low\nSURFACES: none\nFILES: ${t.parts[n - 1].owns.join(", ")}${after ? `\nAFTER: ${after}` : ""}\n\n## Criteria\n${criteriaOf(t.parts[n - 1].criteria)}\n`;

function large(o: { key: string; text: string; parts: Part[]; contract: string }): LargeTicket {
  return {
    key: o.key,
    kind: "feature",
    app: true,
    expect: "merged (as work streams, one builder, or every slice, by arm)",
    text: o.text,
    dryIntake: streamsIntake(o.parts, o.contract),
    large: true,
    parts: o.parts,
    contract: o.contract,
  };
}

export const LARGE: LargeTicket[] = [
  large({
    key: "reservations",
    text: "Members can reserve a book when no copy is free. POST /books/:id/reservations reserves it (201 with { id, book_id, member, created_at }); it is a 409 when a copy is free now, when the member already has the book out, or already reserved it, and a 404 for an unknown book. GET /reservations lists the member's own reservations, oldest first, each with the book's title. DELETE /reservations/:id cancels one of their own (204; someone else's or an unknown one is a 404). While a book has reservations, a copy that comes back is held for the first member in line: only they may borrow it (anyone else gets a 409), and borrowing it ends their reservation.",
    parts: [
      {
        name: "api",
        goal: "Add the reservation routes to server.js (POST /books/:id/reservations, GET /reservations, DELETE /reservations/:id) and make borrowing respect and end reservations",
        owns: ["server.js"],
        criteria: [
          "POST /books/3/reservations as ana is a 201 while ben has Dune",
          "GET /reservations as ana lists Dune",
          "DELETE /reservations/:id of someone else's is a 404",
        ],
      },
      {
        name: "rules",
        goal: "Add lib/reservations.js: who may reserve a book, each member's reservations, cancelling and fulfilling one",
        owns: ["lib/reservations.js"],
        criteria: ["reserving a book with a copy free is a 409", "reserving a book twice is a 409"],
      },
      {
        name: "hold",
        goal: "Make checkBorrow in lib/loans.js hold a returned copy for the members who reserved the book, first in line first",
        owns: ["lib/loans.js"],
        criteria: ["once ben returns Dune, lena (second in line) gets a 409 and ana (first) can borrow it"],
      },
    ],
    contract: [
      "- Reservations live in `db.reservations`, an array of `{ id, book_id, member, created_at }` (`member` is the member's id, `created_at` a YYYY-MM-DD date). server.js creates it on start when it is missing (`db.reservations ??= []`) and saves the store after a change.",
      "- lib/reservations.js exports `reserve(db, book, member, on, id)` → the new reservation, pushed onto db.reservations; it throws `HttpError(409, …)` (from lib/loans.js) when a copy is free now (`availableCopies(book, db.loans) > 0`), when the member has the book out, or already reserved it.",
      "- `cancel(db, id, member)` removes the member's own reservation `id`, or throws `HttpError(404, …)`. `mine(db, member)` → the member's reservations, oldest first (by id). `fulfil(db, book, member)` removes the member's reservation of the book, if any.",
      "- lib/loans.js `checkBorrow(book, member, loans, reservations = [])`: the same checks as today, then, when the book has reservations, a 409 unless the member is among the first N in line (oldest first by id), N being the copies free now.",
      "- server.js borrows with `checkBorrow(book, member, db.loans, db.reservations)`, then `fulfil(db, book, member)` once the loan is made. GET /reservations adds each book's `title`.",
    ].join("\n"),
  }),
  large({
    key: "reports",
    text: "Librarians need reports. GET /reports/summary returns { books, copies, members, on_loan, overdue } for the whole library (overdue: not returned and past its due date). GET /reports/popular?limit=n returns the books borrowed most often, most first (ties by id), each { id, title, author, loans }; limit defaults to 5 and must be a whole number from 1 to 20 (400 otherwise). GET /reports/members returns every member as { id, name, on_loan, overdue, returned }. Members get a 403 on all three.",
    parts: [
      {
        name: "api",
        goal: "Add GET /reports/summary, /reports/popular and /reports/members to server.js: librarians only (403), the limit checked (400), the figures from lib/reports.js",
        owns: ["server.js"],
        criteria: ["GET /reports/summary as ben is a 403", "GET /reports/popular?limit=0 as lena is a 400"],
      },
      {
        name: "figures",
        goal: "Add lib/reports.js: the summary, the most borrowed books and each member's figures",
        owns: ["lib/reports.js"],
        criteria: [
          "GET /reports/summary as lena counts 6 books, 8 copies, 3 members",
          "GET /reports/popular?limit=2 lists the two most borrowed books, most first",
        ],
      },
    ],
    contract: [
      '- lib/reports.js exports three pure functions over the store\'s data `db` and today `on` ("YYYY-MM-DD"); a loan is overdue when `!returned_at && due_at < on`.',
      "- `summary(db, on)` → `{ books, copies, members, on_loan, overdue }` (books: how many books; copies: their copies summed; on_loan: loans not returned).",
      "- `popular(db, limit)` → the books by how many loans each ever had, most first, ties by id, at most `limit`: `[{ id, title, author, loans }]`.",
      "- `members(db, on)` → every member in the store's order: `[{ id, name, on_loan, overdue, returned }]`.",
      "- server.js calls them with `today()` from lib/loans.js, checks the role (403) before anything and the limit (400) before calling `popular`.",
    ].join("\n"),
  }),
  large({
    key: "fines",
    text: "Late returns cost 25 cents a day. GET /members/me/fines returns { owed, paid, fines }: one fine per loan returned after its due date, { loan_id, title, days_late, cents }, and owed is every fine minus what was paid, in cents. A member who owes 500 cents or more can't borrow (409 saying how much). A librarian records a payment with POST /fines/payments { member, cents }: 201 with that member's fines as above; members get a 403, an unknown member a 404, cents that aren't a positive whole number a 400, more than they owe a 409.",
    parts: [
      {
        name: "api",
        goal: "Add GET /members/me/fines and POST /fines/payments to server.js, and refuse a borrow while the member owes too much",
        owns: ["server.js"],
        criteria: ["GET /members/me/fines as ana shows Middlemarch 13 days late, 325 cents", "POST /fines/payments as ben is a 403"],
      },
      {
        name: "fines",
        goal: "Add lib/fines.js: each member's fines, the borrowing limit on what they owe, and recording a payment",
        owns: ["lib/fines.js"],
        criteria: ["a member who owes 500 cents or more gets a 409 on borrowing", "paying more than owed is a 409"],
      },
    ],
    contract: [
      "- Payments live in `db.payments`, an array of `{ member, cents, at }` (`member` the member's id, `at` YYYY-MM-DD); server.js creates it on start when it is missing (`db.payments ??= []`) and saves the store after a payment.",
      "- lib/fines.js exports `finesOf(db, member)` → `{ owed, paid, fines: [{ loan_id, title, days_late, cents }] }`: 25 cents per day between `due_at` and `returned_at` for each loan of the member returned late, minus their payments (owed never below 0).",
      "- `checkFines(db, member)` throws `HttpError(409, …)` (from lib/loans.js) when the member owes 500 cents or more. server.js calls it in a borrow before `newLoan`.",
      "- `pay(db, member, cents, on)` → the member's `finesOf` after the payment; it throws `HttpError(400, …)` unless cents is a positive integer, `HttpError(409, …)` when cents is more than owed. server.js finds the member (404) and checks the role (403) first.",
    ].join("\n"),
  }),
];

export const isLarge = (t: Ticket): t is LargeTicket => "large" in t && (t as LargeTicket).large === true;
