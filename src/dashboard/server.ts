// `kitchen dashboard`: the page (dashboard/dashboard.html) and its data, on 127.0.0.1 only, for every repo on the
// list (repos.ts, ADR 0019); the routes below sit under /r/<key>/, and a key not on the list is a 404.
// `kitchen dashboard --private` (or --port n) serves the one repo it runs in, on the routes as written.
//   GET  /                         the page, with this launch's token in it (no CDN, nothing from elsewhere)
//   GET  /fonts/<name>.woff2       ADR 0048: the page's fonts (Hanken Grotesk, JetBrains Mono), shipped in dashboard/fonts/
//   GET  /kitchen.json             { kitchen: true, version, private, pid, home, repo? }: a second `kitchen dashboard` asks the port
//                                  who holds it (`--restart` stops that pid and starts this build in the same mode)
//   GET  /repos.json               (the list) each repo's key, name, path and its needs-you, running and job counts
//   GET  /data.json                snapshot(repo): every job, read from .kitchen/ on each request, and this launch's
//                                  id (not the token): a tab from an earlier launch sees it changed and reloads once;
//                                  ADR 0032 §1: `kitchenStale` once the build on disk differs from this one, and `restart`
//   GET  /jobs/<id>/detail.json    one job: stage history with its agents' activity, thread, criteria
//   GET  /jobs/<id>/report.html    a job's rendered Report
//   GET  /jobs/<id>/qa/<n>/<f>     ADR 0028: a check's screenshot from its round n QA folder (png or jpeg only)
//   GET  /branches.json          ADR 0026: the New ticket sheet's target choices (branches.ts; asked when the sheet opens)
//   GET  /models.json              ADR 0023: each lane's model and the tool's choices (kitchen models; cached ten minutes)
//   GET  /inbox.json               the outer loop (ADR 0022): sources, the collect running now, items, proposals
//   GET  /inbox/<item>/evidence/<f> a screenshot or transcript triage kept
//   POST /api/<action>             steer, answer, approve, promote, follow-up, merge, pause, stop, resume, reject, ticket, start-runner,
//                                  collect, inbox-run, inbox-hold, inbox-unhold, inbox-remove, inbox-edit, inbox-verdict
//                                  (actions.ts; one that gives the queue work starts an orchestrator when none runs)
//
// The page can change state (ADR 0009), so a POST must come from the page this server served:
// the Host check (DNS rebinding), an Origin, when sent, that is this server's own, the per-launch
// token in `x-kitchen-token`, and `content-type: application/json`. A cross-site form or simple
// request can send neither that header nor that type, and can't read the token.
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { JOB_ID, jobDirOf, scanJobs } from "../engine/store.ts";
import { type Listing, listModels } from "../models/models.ts";
import { KITCHEN_VERSION, staleWatch } from "../version.ts";
import { act, BadRequest } from "./actions.ts";
import { branchesOf } from "./branches.ts";
import { snapshot } from "./data.ts";
import { detail, qaShot } from "./detail.ts";
import { evidenceFile, inboxSnapshot } from "./inbox.ts";
import { addRepo, kitchenHome, type RepoEntry, type RepoList, readRepos, shownPath } from "./repos.ts";
import { whoHolds } from "./restart.ts";

/** ADR 0032 §1: `kitchen dashboard --restart` (restart.ts). */
export { restartDashboard } from "./restart.ts";

export const DASHBOARD_HTML = path.resolve(import.meta.dirname, "..", "..", "dashboard", "dashboard.html");
/** ADR 0048: the page's own fonts (SIL OFL, licences beside them), served from here: never from a font CDN. */
export const FONTS_DIR = path.resolve(import.meta.dirname, "..", "..", "dashboard", "fonts");
export const DEFAULT_PORT = 7357;
/** A POST body larger than this is refused unread. */
export const MAX_BODY = 16 * 1024;

// Sent as HTTP headers (a <meta> CSP can't say frame-ancestors, and X-Frame-Options has no meta form).
const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};
/** The page's own: its inline script and styles, its own data, data: images, its own fonts; nothing from elsewhere; never framed. */
export const PAGE_CSP =
  "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A font file the page may load (`/fonts/hanken-grotesk-latin-400-normal.woff2`), or null. */
export function fontFile(route: string): string | null {
  const m = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(route);
  if (!m) return null;
  const f = path.join(FONTS_DIR, m[1]);
  return fs.existsSync(f) && fs.statSync(f).isFile() ? f : null;
}
/** A Report: no script at all. */
export const REPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const LOCAL = ["127.0.0.1", "localhost", "[::1]"];

/** A path segment decoded, or null when it is malformed. */
function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}
/** A screenshot's or transcript's content type (a QA screenshot is a png or a jpeg only). */
const typeOf = (f: string) => (/\.png$/i.test(f) ? "image/png" : /\.jpe?g$/i.test(f) ? "image/jpeg" : "text/plain; charset=utf-8");
/** The id names one of the repo's jobs. */
const isJob = (repo: string, id: string) => JOB_ID.test(id) && scanJobs(repo).some((e) => e.id === id && e.job);

/** Pure: why a POST is refused, or null. `port` is the one this server listens on. */
export function refusePost(h: http.IncomingHttpHeaders, token: string, port: number): { code: number; why: string } | null {
  const origin = h.origin;
  if (origin !== undefined && !LOCAL.some((n) => origin === `http://${n}:${port}`)) return { code: 403, why: "another origin" };
  const sent = Buffer.from(String(h["x-kitchen-token"] ?? ""));
  const want = Buffer.from(token);
  if (sent.length !== want.length || !timingSafeEqual(sent, want)) return { code: 403, why: "no token, or the wrong one" };
  if (!/^application\/json\s*(;|$)/i.test(String(h["content-type"] ?? ""))) return { code: 415, why: "content-type must be application/json" };
  return null;
}

/** `one`: that repo alone, on the routes without /r/<key> (--private). null: every repo `list` gives, read on each request. */
export function dashboardServer(
  one: string | null,
  o: { token?: string; list?: () => RepoList; stale?: () => boolean; restart?: string } = {},
): http.Server & { token: string; launch: string } {
  const list = o.list ?? (() => readRepos());
  // ADR 0032 §1: this process keeps the code it started with; the page says when the build on disk moved on.
  const stale = o.stale ?? staleWatch();
  const restart = o.restart ?? "kitchen dashboard --restart";
  const token = o.token ?? randomBytes(32).toString("hex");
  // Not a secret: it only tells a tab from an earlier launch (holding that launch's token) that the server restarted.
  const launch = randomBytes(8).toString("hex");
  let page: string | null = null;
  const s = http.createServer((req, res) => {
    const send = (code: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      res.writeHead(code, { "content-type": type, ...HEADERS, ...extra });
      res.end(body);
    };
    const json = (code: number, v: unknown) => send(code, "application/json", JSON.stringify(v));
    // DNS rebinding is refused by the Host check: a page on another site can't reach this server under its own name.
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!LOCAL.includes(host)) return send(403, "text/plain", "localhost only\n");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const port = (s.address() as { port?: number } | null)?.port ?? 0;
    const get = req.method === "GET" || req.method === "HEAD";
    const run = async () => {
      if (get && url.pathname === "/kitchen.json")
        return json(200, {
          kitchen: true,
          version: KITCHEN_VERSION,
          private: one !== null,
          pid: process.pid,
          home: path.resolve(kitchenHome()),
          ...(one ? { repo: one } : {}),
        });
      if (get && (url.pathname === "/" || url.pathname === "/index.html")) {
        page ??= fs
          .readFileSync(DASHBOARD_HTML, "utf8")
          .replace("__KITCHEN_TOKEN__", token)
          .replace("__KITCHEN_LAUNCH__", launch)
          .replace("__KITCHEN_MODE__", one === null ? "repos" : "one");
        return send(200, "text/html; charset=utf-8", page, { "content-security-policy": PAGE_CSP });
      }
      if (get && url.pathname.startsWith("/fonts/")) {
        const f = fontFile(url.pathname);
        if (!f) return send(404, "text/plain", "no such font\n");
        return send(200, "font/woff2", fs.readFileSync(f), { "cache-control": "public, max-age=604800" });
      }
      // Which repo, and the route inside it: the one repo, or the listed repo /r/<key>/ names.
      let repo = one ?? "";
      let route = url.pathname;
      if (one === null) {
        const { repos, last } = list();
        if (get && route === "/repos.json") return json(200, { repos: await Promise.all(repos.map(counts)), last, launch });
        const r = /^\/r\/([A-Za-z0-9._-]+)(\/.*)$/.exec(route);
        const e = r && repos.find((x) => x.key === r[1]);
        if (!r || !e) return send(404, "text/plain", "not found\n");
        repo = e.path;
        route = r[2];
      }
      if (req.method === "POST") {
        const m = /^\/api\/([a-z-]+)$/.exec(route);
        if (!m) return send(404, "text/plain", "not found\n");
        // A refused POST is answered without reading its body, and the connection is closed after the answer.
        const refuse = (code: number, why: string) => {
          res.on("finish", () => req.destroy());
          return send(code, "application/json", JSON.stringify({ ok: false, lines: [why] }), { connection: "close" });
        };
        const no = refusePost(req.headers, token, port);
        if (no) return refuse(no.code, no.why);
        const tooBig = `the request is over ${MAX_BODY} bytes`;
        if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return refuse(413, tooBig);
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_BODY) return refuse(413, tooBig);
          chunks.push(c as Buffer);
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
        } catch {
          return json(400, { ok: false, lines: ["the body must be a JSON object"] });
        }
        try {
          const r = await act(repo, m[1], body);
          return json(r.ok ? 200 : 409, r);
        } catch (e) {
          if (e instanceof BadRequest) return json(400, { ok: false, lines: [e.message] });
          throw e;
        }
      }
      if (!get) return send(405, "text/plain", "GET, HEAD or POST\n", { allow: "GET, HEAD, POST" });
      if (route === "/data.json") return json(200, { ...(await snapshot(repo)), launch, ...(stale() ? { kitchenStale: true, restart } : {}) });
      if (route === "/inbox.json") return json(200, inboxSnapshot(repo));
      if (route === "/models.json") return json(200, await modelsListing(repo));
      if (route === "/branches.json") return json(200, await branchesOf(repo));
      if (route.startsWith("/inbox/")) {
        const rel = decoded(route.slice("/inbox/".length));
        if (rel === null) return send(400, "text/plain", "bad path\n");
        const f = evidenceFile(repo, rel);
        if (!f) return send(404, "text/plain", "no such evidence\n");
        return send(200, typeOf(f), fs.readFileSync(f), { "content-security-policy": REPORT_CSP });
      }
      const q = /^\/jobs\/([^/]+)\/qa\/(\d{1,3})\/(.+)$/.exec(route);
      if (q) {
        const id = decoded(q[1]);
        const rel = decoded(q[3]);
        if (id === null || rel === null) return send(400, "text/plain", "bad path\n");
        const f = isJob(repo, id) ? qaShot(repo, id, Number(q[2]), rel) : null;
        if (!f) return send(404, "text/plain", "no such screenshot\n");
        return send(200, typeOf(f), fs.readFileSync(f), { "content-security-policy": REPORT_CSP });
      }
      const m = /^\/jobs\/([^/]+)\/(report\.html|detail\.json)$/.exec(route);
      if (m) {
        const id = decoded(m[1]);
        if (id === null) return send(400, "text/plain", "bad job id\n");
        if (!isJob(repo, id)) return send(404, "text/plain", "no such job\n");
        if (m[2] === "detail.json") return json(200, await detail(repo, id));
        const f = path.join(jobDirOf(repo, id), "report.html");
        if (!fs.existsSync(f)) return send(404, "text/plain", "no report yet\n");
        // The Report carries its own CSP; this one keeps it from running anything either way.
        return send(200, "text/html; charset=utf-8", fs.readFileSync(f), { "content-security-policy": REPORT_CSP });
      }
      return send(404, "text/plain", "not found\n");
    };
    run().catch((e) => {
      if (!res.headersSent) send(500, "text/plain", `${(e as Error).message}\n`);
      else res.end();
    });
  });
  return Object.assign(s, { token, launch });
}

/** `kitchen models` for the page, at most every ten minutes per repo and tool (it may ask a provider for its list). */
const LISTINGS = new Map<string, { at: number; l: Promise<Listing> }>();
export function modelsListing(repo: string, now = Date.now()): Promise<Listing> {
  let key = repo;
  try {
    key = `${repo}\0${loadConfig(repo).agent.tool}`;
  } catch {}
  const c = LISTINGS.get(key);
  if (c && now - c.at < 600_000) return c.l;
  const l = listModels(repo).catch((e) => {
    LISTINGS.delete(key);
    throw e;
  });
  LISTINGS.set(key, { at: now, l });
  return l;
}

/** A repo's line in the switcher: needs you, running, jobs (the page's own counts, from the same snapshot). */
async function counts(e: RepoEntry) {
  const s = await snapshot(e.path);
  const n = (st: string) => s.jobs.filter((j) => j.state === st && j.pausedBy !== "stop").length;
  return { key: e.key, name: path.basename(e.path), path: shownPath(e.path), you: n("you"), running: n("run"), jobs: s.jobs.length };
}

/**
 * ADR 0032 §1: what `kitchen dashboard --check` proves before `--restart` stops the running dashboard: this build's
 * dashboard modules load, a server builds (it doesn't listen), and its page is there. Throws otherwise.
 */
export function checkBuild(): string {
  dashboardServer(null, { list: () => ({ repos: [], last: null }), stale: () => false });
  if (!fs.readFileSync(DASHBOARD_HTML, "utf8").includes("__KITCHEN_TOKEN__")) throw new Error(`${DASHBOARD_HTML} isn't the dashboard page`);
  return "dashboard ok";
}

/** `kitchen dashboard`: adds the repo to the list, then serves the list on `port`, or, when a Kitchen dashboard already
 *  serves it there, says where and returns null. Something else on the port is an error; it never takes another port.
 *  `private`: this repo alone, not on the list (--private, --port). `listOnly`: the list as it is, no repo added
 *  (what `--restart` starts for a shared dashboard). */
export async function serveDashboard(
  repo: string,
  port: number,
  print: (l: string) => void,
  o: { private?: boolean; file?: string; listOnly?: boolean } = {},
): Promise<http.Server | null> {
  let key = "";
  if (!o.private && !o.listOnly) {
    if (!fs.existsSync(path.join(repo, ".kitchen"))) throw new Error(`${repo} has no .kitchen/ yet: kitchen init first (or kitchen dashboard --private)`);
    key = addRepo(repo, o.file).key;
  }
  const restart = `kitchen dashboard --restart${port === DEFAULT_PORT ? "" : ` --port ${port}`}`;
  const s = o.private ? dashboardServer(repo, { restart }) : dashboardServer(null, { restart, ...(o.file ? { list: () => readRepos(o.file) } : {}) });
  try {
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.listen(port, "127.0.0.1", () => resolve());
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    const who = await whoHolds(port);
    if (who && !who.private && !o.private) {
      print(`already open: http://127.0.0.1:${port}/#${key}`);
      return null;
    }
    throw new Error(
      who
        ? `port ${port} already has a Kitchen dashboard${who.private ? " for one repo (--private)" : ""}: stop it, or pick another with --port`
        : `port ${port} is taken by something that isn't a Kitchen dashboard (or a Kitchen too old to answer /kitchen.json): stop it, or pick a port with --port`,
    );
  }
  const a = s.address();
  print(`dashboard: http://127.0.0.1:${typeof a === "object" && a ? a.port : port}/${key ? `#${key}` : ""}  (this machine only; Ctrl-C stops it)`);
  // ADR 0046 §6: a job still waiting on the person 30 minutes after they were told gets its one reminder, from
  // whichever long-lived Kitchen process looks first (this one, or Sous-chef's host). Each job remembers it was sent.
  const { remind } = await import("../sous-chef/notify.ts");
  const t = setInterval(() => {
    for (const r of o.private ? [repo] : readRepos(o.file).repos.map((x) => x.path))
      try {
        remind(r);
      } catch {}
  }, 60_000);
  t.unref();
  s.once("close", () => clearInterval(t));
  return s;
}
