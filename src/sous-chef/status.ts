// ADR 0046: where Sous-chef keeps its files (under ~/.kitchen, KITCHEN_HOME moves it) and whether it is alive: its
// heartbeat, written by `kitchen sous-chef` on each look, read by `kitchen sous-chef --status` and the dashboard footer.
import fs from "node:fs";
import path from "node:path";
import { kitchenHome } from "../dashboard/repos.ts";
import { writeAtomic } from "../engine/store.ts";
import { type Owner, ownerAlive } from "../lock.ts";

export const sousChefDir = () => path.join(kitchenHome(), "sous-chef");
export const eventsFile = () => path.join(kitchenHome(), "events.jsonl");
export const bugsDir = () => path.join(kitchenHome(), "bugs");
const beatFile = () => path.join(sousChefDir(), "heartbeat.json");

/** Sous-chef's spend: today (this machine's date) and in all, summed over its sessions. */
export type Spend = { day: string; today: number; total: number };
export type Beat = Owner & { at: string; model: string; repos: number; spend: Spend; session?: string };

/** How long without a heartbeat before Sous-chef counts as gone (it beats every 30 s). */
export const BEAT_STALE_MS = 2 * 60_000;

export function readBeat(): Beat | null {
  try {
    return JSON.parse(fs.readFileSync(beatFile(), "utf8")) as Beat;
  } catch {
    return null;
  }
}

export const writeBeat = (b: Beat) => writeAtomic(beatFile(), JSON.stringify(b));

/** This machine's date, as the spend counts days. */
export const dayOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Pure: the spend after a turn that cost `usd`, a new day starting from nothing. */
export function spent(s: Spend | undefined, usd: number, day = dayOf()): Spend {
  const base = s ?? { day, today: 0, total: 0 };
  return { day, today: (base.day === day ? base.today : 0) + usd, total: base.total + usd };
}

export type Status = { running: boolean; text: string; model?: string; spend: Spend | null; at?: string };

/** Whether Sous-chef watches now, in one line, with its spend. */
export function sousChefStatus(now = Date.now(), alive: (o: Owner) => boolean = ownerAlive): Status {
  const b = readBeat();
  if (!b) return { running: false, text: "Sous-chef is not running (start it: kitchen sous-chef)", spend: null };
  const ago = Math.max(0, Math.round((now - Date.parse(b.at)) / 1000));
  const when = ago < 90 ? `${ago}s` : ago < 5400 ? `${Math.round(ago / 60)} min` : `${Math.round(ago / 3600)} h`;
  const spend = { ...b.spend, today: b.spend.day === dayOf(new Date(now)) ? b.spend.today : 0 };
  const money = `$${spend.today.toFixed(2)} today, $${spend.total.toFixed(2)} in all`;
  if (alive(b) && now - Date.parse(b.at) < BEAT_STALE_MS)
    return {
      running: true,
      text: `Sous-chef is watching ${b.repos} repo${b.repos === 1 ? "" : "s"} (pid ${b.pid}, ${b.model}), last look ${when} ago · ${money}`,
      model: b.model,
      spend,
      at: b.at,
    };
  return { running: false, text: `Sous-chef is not running (last seen ${when} ago; start it: kitchen sous-chef) · ${money}`, spend, at: b.at };
}
