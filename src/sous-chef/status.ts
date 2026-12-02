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
/** What the person typed in Sous-chef's terminal, one line each: `--person` words are checked against it (ADR 0046). */
const saidFile = () => path.join(sousChefDir(), "said.jsonl");
export type Said = { at: string; text: string };
export function logSaid(text: string, now = new Date()): void {
  try {
    fs.mkdirSync(sousChefDir(), { recursive: true });
    fs.appendFileSync(saidFile(), `${JSON.stringify({ at: now.toISOString(), text } satisfies Said)}\n`);
  } catch {}
}
export function readSaid(): Said[] {
  try {
    return fs
      .readFileSync(saidFile(), "utf8")
      .split("\n")
      .flatMap((l) => {
        try {
          return l.trim() ? [JSON.parse(l) as Said] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Sous-chef's spend: today (this machine's date) and in all, summed over its sessions. */
export type Spend = { day: string; today: number; total: number };
/**
 * `lastTurn`: its session's last turn; `waiting`: since when something handed to it waits for a turn; `lastOutput`: the
 * session's last line of output (a long turn still streams). `tokens`: a Codex session's spend (Codex reports tokens,
 * not dollars: ADR 0030 §6), counted the same way.
 */
export type Beat = Owner & {
  at: string;
  model: string;
  repos: number;
  spend: Spend;
  tokens?: Spend;
  session?: string;
  lastTurn?: string;
  waiting?: string;
  lastOutput?: string;
};
/** Woken this long without a turn, Sous-chef is not responding (its process may live and beat all the same). */
export const NO_TURN_MS = 10 * 60_000;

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

/** Pure: a token count in a few characters (1.2M, 340k, 900). */
export const tokenWords = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

/** `responding`: false when its process beats but its session took no turn for NO_TURN_MS since it was woken. */
export type Status = { running: boolean; responding: boolean; text: string; model?: string; spend: Spend | null; at?: string };

/** Whether Sous-chef watches now, in one line, with its spend. */
export function sousChefStatus(now = Date.now(), alive: (o: Owner) => boolean = ownerAlive): Status {
  const b = readBeat();
  if (!b) return { running: false, responding: false, text: "Sous-chef is not running (start it: kitchen sous-chef)", spend: null };
  const ago = Math.max(0, Math.round((now - Date.parse(b.at)) / 1000));
  const when = ago < 90 ? `${ago}s` : ago < 5400 ? `${Math.round(ago / 60)} min` : `${Math.round(ago / 3600)} h`;
  const spend = { ...b.spend, today: b.spend.day === dayOf(new Date(now)) ? b.spend.today : 0 };
  const tokens = b.tokens && { ...b.tokens, today: b.tokens.day === dayOf(new Date(now)) ? b.tokens.today : 0 };
  const money = [
    ...(!tokens || spend.total > 0 ? [`$${spend.today.toFixed(2)} today, $${spend.total.toFixed(2)} in all`] : []),
    ...(tokens ? [`${tokenWords(tokens.today)} tokens today, ${tokenWords(tokens.total)} in all (Codex)`] : []),
  ].join(", ");
  // Not responding: woken, and no output at all since (a long turn that still streams is working).
  const stuck = b.waiting ? now - Math.max(Date.parse(b.waiting), b.lastOutput ? Date.parse(b.lastOutput) : 0) : 0;
  if (alive(b) && now - Date.parse(b.at) < BEAT_STALE_MS && stuck >= NO_TURN_MS)
    return {
      running: true,
      responding: false,
      text: `Sous-chef is not responding: no output for ${Math.round(stuck / 60_000)} min since it was woken (pid ${b.pid}; stop it in its terminal and start it again) · ${money}`,
      model: b.model,
      spend,
      at: b.at,
    };
  if (alive(b) && now - Date.parse(b.at) < BEAT_STALE_MS)
    return {
      running: true,
      responding: true,
      text: `Sous-chef is watching ${b.repos} repo${b.repos === 1 ? "" : "s"} (pid ${b.pid}, ${b.model}), last look ${when} ago · ${money}`,
      model: b.model,
      spend,
      at: b.at,
    };
  return {
    running: false,
    responding: false,
    text: `Sous-chef is not running (last seen ${when} ago; start it: kitchen sous-chef) · ${money}`,
    spend,
    at: b.at,
  };
}
