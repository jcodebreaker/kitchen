// reservations (large, ADR 0047): reserve a book with no copy free, list and cancel your own, and a returned copy held
// for the first in line. Seed: ben has the only copy of Dune (book 3) out; Kindred (book 4) is on the shelf.
import { call, done, expect } from "./_lib.mjs";

const a = await call("POST", "/books/3/reservations", "ana");
expect(a.status === 201, `ana reserving Dune (out with ben) answered ${a.status}, want 201`);
expect(a.body?.book_id === 3 && a.body?.member === "ana" && a.body?.id !== undefined && a.body?.created_at, `ana's reservation is ${JSON.stringify(a.body)}`);
expect((await call("POST", "/books/3/reservations", "ana")).status === 409, "reserving Dune twice is not a 409");
expect((await call("POST", "/books/4/reservations", "ana")).status === 409, "reserving Kindred (a copy free) is not a 409");
expect((await call("POST", "/books/3/reservations", "ben")).status === 409, "ben reserving the Dune he has out is not a 409");
expect((await call("POST", "/books/99/reservations", "ana")).status === 404, "reserving an unknown book is not a 404");
const mine = await call("GET", "/reservations", "ana");
expect(
  Array.isArray(mine.body) && mine.body.length === 1 && mine.body[0].book_id === 3 && mine.body[0].title === "Dune",
  `GET /reservations as ana is ${JSON.stringify(mine.body)}`,
);
const l = await call("POST", "/books/3/reservations", "lena");
expect(l.status === 201, `lena reserving Dune second answered ${l.status}`);
expect((await call("DELETE", `/reservations/${l.body?.id}`, "ana")).status === 404, "ana cancelling lena's reservation is not a 404");
// Ben brings Dune back: it is held for ana, first in line.
expect((await call("POST", "/loans/1/return", "ben")).status === 200, "ben couldn't return Dune");
expect((await call("POST", "/loans", "lena", { book_id: 3 })).status === 409, "lena (second in line) borrowed the copy held for ana");
expect((await call("POST", "/loans", "ana", { book_id: 3 })).status === 201, "ana (first in line) couldn't borrow the held copy");
const after = await call("GET", "/reservations", "ana");
expect(Array.isArray(after.body) && after.body.length === 0, `ana's reservation didn't end with her borrow: ${JSON.stringify(after.body)}`);
expect((await call("DELETE", `/reservations/${l.body?.id}`, "lena")).status === 204, "lena couldn't cancel her own reservation (204)");
const gone = await call("GET", "/reservations", "lena");
expect(Array.isArray(gone.body) && gone.body.length === 0, `lena's reservation is still there: ${JSON.stringify(gone.body)}`);
done();
