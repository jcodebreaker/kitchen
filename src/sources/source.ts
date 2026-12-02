// Where tickets come from (PLAN §1 sources/). One interface for prompt tickets
// (prompt.ts): ask the author a question (needs-info).
import type { Job, TicketRef } from "../engine/machine.ts";

export type IncomingTicket = { ref: TicketRef; title: string; body: string; author?: string };

export interface TicketSource {
  readonly kind: TicketRef["source"];
  /** Post a question to the author (needs-info). Idempotent by key. */
  ask(job: Job, o: { key: string; text: string }): Promise<void>;
}
