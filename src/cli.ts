#!/usr/bin/env node
// `kitchen` entry point (ADR 0016). Runs in the repo it is started in (or --repo <dir>); started inside one of its
// job worktrees (.worktrees/<job>), in the main checkout that owns them.
import path from "node:path";
import * as cmd from "./cli/commands.ts";
import { quietOnEpipe } from "./cli/epipe.ts";
import { parse } from "./cli/flags.ts";
import { COMMAND_HELP, HELP } from "./cli/help.ts";
import { dashboardVerb, initVerb, jobVerb, modelsVerb, qaVerb, verifyVerb } from "./cli/verbs.ts";
import * as control from "./engine/control.ts";

async function main(argv: string[]): Promise<number> {
  // ADR 0046: inside Sous-chef's Codex sandbox, a verb runs in its host, outside the sandbox (sous-chef/broker.ts).
  const broker = process.env.KITCHEN_SOUS_CHEF_BROKER;
  if (broker) return (await import("./sous-chef/broker.ts")).forward(broker, argv);
  const [name, ...rest] = argv;
  const out = (l: string) => console.log(l);
  if (name === undefined || name === "help" || name === "--help" || name === "-h") {
    if (name === undefined) {
      const here = await import("./cli/here.ts");
      console.log(`${here.hereLine(here.kitchenRepo(process.cwd()))}\n`);
    }
    console.log(HELP);
    return name === undefined ? 2 : 0;
  }
  if (name === "--version" || name === "-v") {
    console.log((await import("./version.ts")).KITCHEN_VERSION);
    return 0;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    const h = COMMAND_HELP[name];
    if (!h) {
      console.error(`kitchen: unknown command ${name}\n\nkitchen --help for the list`);
      return 2;
    }
    console.log(`usage: ${h}`);
    return 0;
  }
  const { INBOX_FLAGS } = await import("./inbox/cli.ts");
  const f = parse(rest, [
    "repo",
    "to",
    "into",
    "port",
    "tool",
    "max-usd",
    "name",
    "script",
    "header",
    "data",
    "url",
    "from-schedule",
    "as",
    "key",
    "note",
    "finding",
    "person",
    "model",
    ...INBOX_FLAGS,
  ]);
  // Inside a job's worktree (.worktrees/<job>), the main checkout: that is where the jobs live.
  const repo = f.vals.repo?.[0] ? path.resolve(f.vals.repo[0]) : (await import("./cli/here.ts")).kitchenRepo(process.cwd());
  const v = (k: string) => f.vals[k]?.[0];
  const need = (i: number, what: string) => {
    if (!f.pos[i]) throw new Error(`kitchen ${name} needs ${what}`);
    return f.pos[i];
  };
  const json = f.flags.has("--json");
  /** A command called without its verb: its help, as --help prints it, as a usage error. */
  const usage = () => {
    console.error(`usage: ${COMMAND_HELP[name]}`);
    return 2;
  };
  /** ADR 0025 §2: a verb that gives the queue work wakes Kitchen (run/wake.ts) unless --no-run; its line says so. */
  const waking = async (verb: (o: (l: string) => void) => Promise<number> | number): Promise<number> => {
    const lines: string[] = [];
    try {
      const code = await verb((l) => lines.push(l));
      const said: string[] = json ? [] : lines;
      if (code === 0) await (await import("./run/wake.ts")).wake(repo, said, { noRun: f.flags.has("--no-run"), cli: import.meta.filename });
      if (json) for (const l of said) console.error(l);
      return code;
    } finally {
      for (const l of lines) out(l);
    }
  };
  switch (name) {
    case "init":
      return initVerb(repo, f, out);
    case "doctor":
      return (await import("./doctor/doctor.ts")).doctor(repo, out, { app: f.flags.has("--app"), reset: f.flags.has("--reset") });
    case "skills": {
      const r = (await import("./init/skills-report.ts")).skillsReport(repo);
      for (const l of [`role skills: ${r.summary}`, ...r.lines]) out(l);
      return 0;
    }
    case "dashboard":
      return dashboardVerb(repo, f, import.meta.filename, out);
    case "ticket": {
      const check = f.flags.has("--check");
      // ADR 0028 §5: a check filed on a timer (or, with off, no longer).
      if (v("every") !== undefined) {
        if (!check) throw new Error('--every files a check on a timer: kitchen ticket --check --every day "<what to check>"');
        const { scheduleCheck } = await import("./inbox/schedule.ts");
        // A target a ticket couldn't take installs no schedule either.
        if (v("into") && v("every") !== "off") {
          const why = await (await import("./engine/staging.ts")).refuseTarget(repo, (await import("./config.ts")).loadConfig(repo), v("into") as string);
          if (why) throw new Error(why);
        }
        for (const l of scheduleCheck(repo, import.meta.filename, f.pos.join(" "), v("every") as string, {}, v("into"))) out(l);
        return 0;
      }
      // A schedule's tick says so (argvOf): the job records it was filed by its schedule, and how often.
      const schedule = check ? v("from-schedule") : undefined;
      return waking((o) => control.ticket(repo, f.pos.join(" ") || need(0, '"<text>"'), o, { into: v("into"), check, schedule }));
    }
    case "schedules":
      for (const l of (await import("./inbox/schedule.ts")).schedulesLines(repo)) out(l);
      return 0;
    case "promote":
      return waking((o) => control.promote(repo, need(0, "<id>"), o));
    case "run": {
      // `kitchen run` starts a paid session: a flag it doesn't know (a typo, `--status`) stops it instead.
      const odd = [...[...f.flags].filter((x) => !["--detach", "--stop", "--print", "--json", "--wake"].includes(x)), ...f.pos];
      if (odd.length) {
        console.error(
          `kitchen run: unknown ${odd.join(", ")} (it takes --detach, --stop, --print, --wake, --max-usd <n>). Nothing started.${odd.includes("--status") ? " For the queue's state: kitchen status" : ""}`,
        );
        return 2;
      }
      // The run's budget: dollars above 0, as agent.max_usd in kitchen.yaml.
      const maxUsd = v("max-usd") === undefined ? undefined : Number(v("max-usd"));
      if (maxUsd !== undefined && !(Number.isFinite(maxUsd) && maxUsd > 0)) {
        console.error(`kitchen run: --max-usd takes a number of dollars above 0 (got ${v("max-usd")}). Nothing started.`);
        return 2;
      }
      // ADR 0046: a stopped run started again in the background, unless one works the queue (run/wake.ts).
      if (f.flags.has("--wake")) {
        const lines: string[] = [`kitchen run --wake (${path.basename(repo)})`];
        await (await import("./run/wake.ts")).wake(repo, lines, { cli: import.meta.filename });
        for (const l of lines) out(l);
        return 0;
      }
      return (await import("./run/orchestrator.ts")).run(
        repo,
        {
          detach: f.flags.has("--detach"),
          stop: f.flags.has("--stop"),
          print: f.flags.has("--print"),
          maxUsd,
          cli: import.meta.filename,
        },
        out,
      );
    }
    case "status":
      return cmd.status(repo, out, { json, all: f.flags.has("--all") });
    case "report":
      return cmd.report(repo, out, { json });
    case "resume":
      return waking((o) => control.resume(repo, need(0, "<id>"), o));
    case "feedback":
      return waking((o) => control.feedback(repo, need(0, "<id>"), f.pos.slice(1).join(" "), o, { to: v("to") }));
    case "reject":
      return control.reject(repo, need(0, "<id>"), out);
    case "remove":
      return control.remove(repo, need(0, "<id>"), out);
    case "restore":
      return control.restore(repo, need(0, "<id>"), out);
    case "approve":
      return waking((o) => control.approve(repo, need(0, "<id>"), o));
    case "merge": {
      const r = await (await import("./engine/jobs.ts")).mergeHeld(repo, need(0, "<id>"));
      out("refused" in r ? r.refused : r.to === "regress" ? `${r.line}; the orchestrator drives them (kitchen run), then it lands` : r.line);
      return "refused" in r ? 1 : 0;
    }
    case "refine":
      return (await import("./engine/refine.ts")).refine(repo, need(0, "<id>"), out);
    case "steer":
    case "message":
      return (await control.steer(repo, need(0, "<id>"), f.pos.slice(1).join(" "), out, { to: v("to"), note: v("note") })).code;
    case "note":
      return control.note(repo, need(0, "<id>"), f.pos.slice(1).join(" ") || need(1, '"<text>"'), out, { ask: f.flags.has("--ask") });
    case "sous-chef": {
      const host = await import("./sous-chef/host.ts");
      if (f.flags.has("--status")) return host.status(out);
      const tool = v("tool") ?? "claude";
      if (tool !== "claude" && tool !== "codex") throw new Error(`kitchen sous-chef --tool takes claude or codex, not ${tool}`);
      return host.sousChef({ model: v("model"), tool, cli: import.meta.filename }, out);
    }
    case "pause":
      return control.pause(repo, need(0, "<id>"), out);
    case "stop":
      return control.stop(repo, need(0, "<id>"), out);
    case "job":
      if (!f.pos[0]) return usage();
      // ADR 0046: Sous-chef's verbs. A restarted lane needs a run to start it again: the verb wakes one.
      if (f.pos[0] === "restart") return waking((o) => control.restart(repo, need(1, "<id>"), o, { note: v("note") }));
      if (f.pos[0] === "overrule") return waking((o) => control.overrule(repo, need(1, "<id>"), v("finding"), v("person"), o));
      if (f.pos[0] === "hand-back") return control.handBack(repo, need(1, "<id>"), v("person"), out);
      return jobVerb(repo, f, json, out);
    case "qa":
      if (!f.pos[0]) return usage();
      return qaVerb(repo, f, out);
    case "verify":
      return verifyVerb(repo, f, json, out);
    case "models":
      return modelsVerb(repo, f, json, out);
    case "inbox":
      return f.pos[0] === "run"
        ? waking(async (o) => (await import("./inbox/cli.ts")).inboxVerb(repo, f, json, o))
        : (await import("./inbox/cli.ts")).inboxVerb(repo, f, json, out);
    case "collect":
      return (await import("./inbox/cli.ts")).collectVerb(repo, f, import.meta.filename, out);
    case "sources":
      return (await import("./inbox/cli.ts")).sourcesVerb(repo, f, json, out);
    default:
      console.error(`kitchen: unknown command ${name}\n\nkitchen --help for the list`);
      return 2;
  }
}

quietOnEpipe(process.stdout);
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(`kitchen: ${(e as Error).message}`);
    process.exitCode = 1;
  },
);
