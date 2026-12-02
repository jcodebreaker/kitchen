// ADR 0046 §1: Sous-chef's terminal. Its session's stream-json lines, said the way Claude Code says them: what it
// writes after a ⏺, each tool call it makes on a dim ⎿ line, a refusal in its words. Pure: a line in, lines out.

/** Colours, or none when the output isn't a terminal. */
export type Paint = { dim: (s: string) => string; accent: (s: string) => string; bad: (s: string) => string };
export const PLAIN: Paint = { dim: (s) => s, accent: (s) => s, bad: (s) => s };
export const ANSI: Paint = {
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  accent: (s) => `\x1b[38;5;208m${s}\x1b[39m`,
  bad: (s) => `\x1b[31m${s}\x1b[39m`,
};

const one = (s: string, n = 160) => {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length > n ? `${l.slice(0, n - 1)}…` : l;
};

/** A tool call in a few words: the command, the file, the pattern. */
function toolLine(name: string, input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? "";
  return `${name}${v ? `  ${one(String(v), 140)}` : ""}`;
}

type Block = { type?: string; text?: string; name?: string; input?: Record<string, unknown>; is_error?: boolean; content?: unknown };

/** Pure: what to print for one stdout line of the session (nothing for most). */
export function render(line: string, p: Paint = PLAIN): string[] {
  let e: { type?: string; subtype?: string; isReplay?: boolean; message?: { content?: unknown }; is_error?: boolean; result?: unknown };
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  const blocks = (Array.isArray(e.message?.content) ? e.message?.content : []) as Block[];
  if (e.type === "assistant") {
    const out: string[] = [];
    for (const b of blocks) {
      if (b.type === "text" && b.text?.trim()) {
        const [first, ...rest] = b.text.trim().split("\n");
        out.push(`${p.accent("⏺")} ${first}`, ...rest.map((l) => `  ${l}`), "");
      } else if (b.type === "tool_use" && b.name) out.push(p.dim(`  ⎿ ${toolLine(b.name, b.input ?? {})}`));
    }
    return out;
  }
  if (e.type === "user" && !e.isReplay) {
    // A tool call refused (a guard hook, a verb that said no): its first line, so the person sees why.
    return blocks
      .filter((b) => b.type === "tool_result" && b.is_error)
      .map((b) => {
        const c = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as Block[]).map((x) => x.text ?? "").join(" ") : "";
        return p.bad(`    ✗ ${one(c, 200)}`);
      });
  }
  if (e.type === "result" && e.is_error) return [p.bad(`  ⚠ ${one(String(e.result ?? e.subtype ?? "the turn failed"), 200)}`)];
  return [];
}
