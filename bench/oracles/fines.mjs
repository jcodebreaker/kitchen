// fines (large, ADR 0047): 25 cents a day for a late return, borrowing refused from 500 cents owed, payments recorded
// by a librarian. Seed: ana returned Middlemarch 13 days late (325 cents); ben has Dune out since January 2025.
import { call, done, expect } from "./_lib.mjs";

const days = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
const ana = (await call("GET", "/members/me/fines", "ana")).body;
expect(ana?.owed === 325 && ana?.paid === 0, `ana owes ${ana?.owed} (paid ${ana?.paid}), want 325 (0)`);
const f = ana?.fines?.[0];
expect(
  ana?.fines?.length === 1 && f?.loan_id === 2 && f?.title === "Middlemarch" && f?.days_late === 13 && f?.cents === 325,
  `ana's fines are ${JSON.stringify(ana?.fines)}`,
);
expect((await call("POST", "/loans", "ana", { book_id: 4 })).status === 201, "ana (owing 325, under 500) couldn't borrow");
// Ben brings Dune back long after its due date: he owes far more than 500 and can't borrow.
const back = await call("POST", "/loans/1/return", "ben");
expect(back.status === 200, `ben couldn't return Dune (${back.status})`);
const want = days("2025-01-16", back.body?.returned_at ?? new Date().toISOString().slice(0, 10)) * 25;
const ben = (await call("GET", "/members/me/fines", "ben")).body;
expect(ben?.owed === want, `ben owes ${ben?.owed}, want ${want}`);
const refused = await call("POST", "/loans", "ben", { book_id: 5 });
expect(refused.status === 409 && /owe/i.test(refused.body?.error ?? ""), `ben borrowing while owing answered ${refused.status} ${refused.body?.error}`);
expect((await call("POST", "/fines/payments", "ben", { member: "ben", cents: 100 })).status === 403, "a member recording a payment is not a 403");
expect((await call("POST", "/fines/payments", "lena", { member: "zed", cents: 100 })).status === 404, "a payment for an unknown member is not a 404");
expect((await call("POST", "/fines/payments", "lena", { member: "ben", cents: 0 })).status === 400, "a payment of 0 cents is not a 400");
expect((await call("POST", "/fines/payments", "lena", { member: "ben", cents: want + 1 })).status === 409, "paying more than owed is not a 409");
const paid = await call("POST", "/fines/payments", "lena", { member: "ben", cents: want });
expect(paid.status === 201 && paid.body?.owed === 0 && paid.body?.paid === want, `paying it all answered ${paid.status} ${JSON.stringify(paid.body)}`);
expect((await call("POST", "/loans", "ben", { book_id: 5 })).status === 201, "ben couldn't borrow once he paid");
done();
