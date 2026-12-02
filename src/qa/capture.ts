// `kitchen qa page|http <ref>`: the evidence QA cites, saved in the ref's evidence folder. ADR 0031 §2: each page and
// http capture gets a `<file>.meta.json` stamp (job, round, commit, URL, app instance; a page its browser) that readQa
// checks.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.ts";
import { git } from "../engine/git.ts";
import { type CaptureMeta, metaFile } from "../engine/lanes.ts";
import { findJob, updateJob, writeAtomic } from "../engine/store.ts";
import { isRunId } from "../verify/paths.ts";
import { type BrowserChoice, browserWords, failedLines, launchBrowser } from "./browser.ts";
import { baseUrl, jobPaths, join, reachable, readState, runUrl } from "./target.ts";

export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** Header names whose values are secrets: masked in every transcript and saved file (ADR 0033). */
const SECRET = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$|token/i;
/** Pure: headers with each secret value cut to its first 4 characters and an ellipsis. */
export const mask = (h: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET.test(k) ? `${v.slice(0, 4)}…` : v]));
/** Pure: `--header 'Name: value'` flags as a map. */
export function parseHeaders(hs: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const h of hs) {
    const i = h.indexOf(":");
    if (i < 1) throw new Error(`--header takes 'Name: value', got ${h}`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  return headers;
}

/**
 * ADR 0031 §2: stamp each capture `kitchen qa page|http` saved with where it came from: the job and round (or the
 * verify run), the lane, the checkout's commit and whether it was dirty, the URL, the app instance, when, and (ADR
 * 0034 §3) the browser a page was taken in, which the QA lane's `tested` names too. Never throws: a capture without a
 * stamp is still evidence.
 */
export async function stampCaptures(
  repo: string,
  ref: string,
  wt: string,
  url: string,
  files: string[],
  browser?: { name: string; version: string },
): Promise<void> {
  try {
    const sha = (await git(wt, ["rev-parse", "--verify", "-q", "HEAD"], { allowFail: true })).stdout.trim();
    const dirty = !!(await git(wt, ["status", "--porcelain", "--untracked-files=no"], { allowFail: true })).stdout.trim();
    const job = isRunId(ref) ? null : findJob(repo, ref);
    const st = readState(repo, job?.id ?? ref);
    const meta: CaptureMeta = {
      ...(job ? { job: job.id, round: job.round, lane: job.stage } : { run: ref }),
      sha,
      dirty,
      url,
      app: st ? { ...(st.pid ? { pid: st.pid } : {}), at: st.at } : null,
      ...(browser ? { browser } : {}),
      at: new Date().toISOString(),
    };
    for (const f of files) if (fs.existsSync(f)) writeAtomic(metaFile(f), `${JSON.stringify(meta, null, 2)}\n`);
    const words = browser && browserWords(browser);
    if (job?.stage === "qa" && words && job.tested?.browser !== words)
      await updateJob(repo, job.id, (j) => {
        if (j.stage === "qa" && j.tested) j.tested.browser = words;
        return j;
      });
  } catch {}
}

type Page = {
  goto(u: string, o: object): Promise<unknown>;
  on(e: string, f: (x: unknown) => void): void;
  screenshot(o: object): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  innerText(s: string): Promise<string>;
  setDefaultTimeout(n: number): void;
};
type Browser = { newContext(o: object): Promise<{ newPage(): Promise<Page> }>; close(): Promise<void>; version(): string };

/** `launch`: a seam for tests (how a browser QA found is started). */
export async function page(
  repo: string,
  ref: string,
  target: string,
  o: { name: string; script?: string; launch?: (b: BrowserChoice) => Promise<Browser> },
  out: (l: string) => void,
): Promise<number> {
  if (!NAME.test(o.name)) throw new Error("--name: letters, digits, . _ - (a file name without a folder)");
  const { id: jid, wt, out: dir } = jobPaths(repo, ref);
  const base = baseUrl(repo, jid);
  if (!base && !/^https?:/.test(target)) {
    out(`page: the app is not up: kitchen qa up ${jid} first`);
    return 1;
  }
  const url = join(base ?? "", target);
  if (!reachable(url, runUrl(repo, jid))) throw new Error(`page: ${url} is not this machine (127.0.0.1 or localhost only)`);
  // ADR 0034: the installed browser (or the pinned one), the next in order when one doesn't start; nothing downloaded.
  const got = await launchBrowser<Browser>(loadConfig(repo), { launch: o.launch });
  if ("refusal" in got) {
    out(`page: ${got.refusal}`);
    return 1;
  }
  const { browser, choice } = got;
  if (got.failed.length) {
    for (const l of failedLines(got.failed)) out(`page: ${l.trim() === l ? l : l.slice(2)}`);
    out(`page: used ${choice.name} (${choice.executable}) instead`);
  }
  const used = { name: choice.name, version: "" };
  const errors: string[] = [];
  let ok = true;
  let why = "";
  // Everything after the launch is in the try: the browser is closed whatever throws, its version too.
  try {
    used.version = browser.version();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", timezoneId: "UTC" });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15_000);
    p.on("pageerror", (e) => errors.push(String(e)));
    p.on("console", (m) => {
      const msg = m as { type(): string; text(): string };
      if (msg.type() === "error") errors.push(msg.text());
    });
    const res = (await p.goto(url, { waitUntil: "load" })) as { status(): number } | null;
    if (o.script) {
      const mod = (await import(pathToFileURL(path.resolve(o.script)).href)) as { default?: (page: Page, ctx: object) => Promise<unknown> };
      if (typeof mod.default !== "function") throw new Error(`${o.script} must export a default async function (page, ctx)`);
      await mod.default(p, { url: base ?? url, job: jid, dir });
    }
    await p.screenshot({ path: path.join(dir, `${o.name}.png`), fullPage: true });
    const text = (await p.innerText("body").catch(() => "")).slice(0, 6000);
    writeAtomic(
      path.join(dir, `${o.name}.txt`),
      [
        `opened: ${url}`,
        `status: ${res?.status() ?? "?"}`,
        `final url: ${p.url()}`,
        `title: ${await p.title()}`,
        `browser: ${used.name} ${used.version}, 1280x800`,
        `console errors: ${errors.length ? `\n${errors.map((e) => `  ${e}`).join("\n")}` : "none"}`,
        "",
        "visible text:",
        text,
        "",
      ].join("\n"),
    );
  } catch (e) {
    ok = false;
    why = (e as Error).message.split("\n")[0];
    writeAtomic(path.join(dir, `${o.name}.txt`), `opened: ${url}\nerror: ${(e as Error).message}\nconsole errors: ${errors.join("\n") || "none"}\n`);
  } finally {
    await browser.close();
  }
  await stampCaptures(repo, jid, wt, url, [path.join(dir, `${o.name}.png`), path.join(dir, `${o.name}.txt`)], used.version ? used : undefined);
  out(
    ok
      ? `page: ${o.name}.png and ${o.name}.txt in ${path.relative(repo, dir)}${errors.length ? ` (${errors.length} console errors)` : ""}`
      : `page: failed: ${why} (${o.name}.txt)`,
  );
  return ok ? 0 : 1;
}

export async function http(
  repo: string,
  ref: string,
  method: string,
  target: string,
  o: { name: string; headers: string[]; data?: string },
  out: (l: string) => void,
): Promise<number> {
  if (!NAME.test(o.name)) throw new Error("--name: letters, digits, . _ - (a file name without a folder)");
  const { id: jid, wt, out: dir } = jobPaths(repo, ref);
  const base = baseUrl(repo, jid);
  if (!base && !/^https?:/.test(target)) {
    out(`http: the app is not up: kitchen qa up ${jid} first`);
    return 1;
  }
  const url = join(base ?? "", target);
  if (!reachable(url, runUrl(repo, jid))) throw new Error(`http: ${url} is not this machine (127.0.0.1 or localhost only)`);
  const headers = parseHeaders(o.headers);
  if (o.data !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  const req = [`${method.toUpperCase()} ${url}`, ...Object.entries(mask(headers)).map(([k, v]) => `${k}: ${v}`), "", o.data ?? ""].join("\n");
  let resText: string;
  let status = 0;
  try {
    const r = await fetch(url, { method: method.toUpperCase(), headers, body: o.data, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    status = r.status;
    const body = await r.text();
    resText = [
      `HTTP ${r.status} ${r.statusText}`,
      // Response headers as sent (the local app's session: QA needs Set-Cookie and CSRF tokens to go on), every
      // Set-Cookie kept.
      ...[...r.headers].filter(([k]) => k !== "set-cookie").map(([k, v]) => `${k}: ${v}`),
      ...r.headers.getSetCookie().map((v) => `set-cookie: ${v}`),
      "",
      body.length > 20000 ? `${body.slice(0, 20000)}\n…` : body,
    ].join("\n");
  } catch (e) {
    resText = `request failed: ${(e as Error).message}`;
  }
  writeAtomic(path.join(dir, `${o.name}.http.txt`), `# request\n${req}\n\n# response\n${resText}\n`);
  await stampCaptures(repo, jid, wt, url, [path.join(dir, `${o.name}.http.txt`)]);
  out(`http: ${method.toUpperCase()} ${target} → ${status || "no response"} (${o.name}.http.txt)`);
  return status ? 0 : 1;
}
