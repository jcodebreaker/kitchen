// reports (large, ADR 0047): librarians' summary, most borrowed books and members' figures; members get a 403.
// Seed: 6 books, 8 copies, 3 members; ben has Dune out (overdue), ana returned Middlemarch and The Hobbit.
import { call, done, expect } from "./_lib.mjs";

for (const p of ["/reports/summary", "/reports/popular", "/reports/members"])
  expect((await call("GET", p, "ben")).status === 403, `GET ${p} as ben is not a 403`);
// Ana borrows Middlemarch again: it is now the most borrowed book (2 loans).
expect((await call("POST", "/loans", "ana", { book_id: 6 })).status === 201, "ana couldn't borrow Middlemarch");
const s = (await call("GET", "/reports/summary", "lena")).body;
expect(
  s?.books === 6 && s?.copies === 8 && s?.members === 3 && s?.on_loan === 2 && s?.overdue === 1,
  `the summary is ${JSON.stringify(s)}, want books 6, copies 8, members 3, on_loan 2, overdue 1`,
);
const top = (await call("GET", "/reports/popular?limit=2", "lena")).body;
expect(
  Array.isArray(top) && top.length === 2 && top[0]?.id === 6 && top[0]?.loans === 2 && top[1]?.id === 1 && top[1]?.loans === 1,
  `popular?limit=2 is ${JSON.stringify(top)}, want Middlemarch (2) then The Hobbit (1, lowest id of the ties)`,
);
expect(top?.[0]?.title === "Middlemarch" && top?.[0]?.author === "George Eliot", "a popular row lacks its title or author");
const all = (await call("GET", "/reports/popular", "lena")).body;
expect(Array.isArray(all) && all.length === 5, `popular without a limit has ${Array.isArray(all) ? all.length : "no"} rows, want 5`);
for (const bad of ["0", "21", "abc"]) expect((await call("GET", `/reports/popular?limit=${bad}`, "lena")).status === 400, `limit=${bad} is not a 400`);
const ms = (await call("GET", "/reports/members", "lena")).body;
const m = (id) => (Array.isArray(ms) ? ms.find((x) => x.id === id) : undefined);
expect(m("ben")?.on_loan === 1 && m("ben")?.overdue === 1 && m("ben")?.returned === 0, `ben's figures are ${JSON.stringify(m("ben"))}`);
expect(
  m("ana")?.on_loan === 1 && m("ana")?.overdue === 0 && m("ana")?.returned === 2 && m("ana")?.name === "Ana Lima",
  `ana's figures are ${JSON.stringify(m("ana"))}`,
);
expect(m("lena")?.on_loan === 0 && m("lena")?.returned === 0, `lena's figures are ${JSON.stringify(m("lena"))}`);
done();
