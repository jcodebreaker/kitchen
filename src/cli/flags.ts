// The command line after the command's name: positionals, flags, and the --name value pairs.

export type Flags = { pos: string[]; flags: Set<string>; vals: Record<string, string[]> };

/** --name value pairs for the names in `valued`; other --x are flags; the rest are positionals. */
export function parse(rest: string[], valued: string[]): Flags {
  const f: Flags = { pos: [], flags: new Set(), vals: {} };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--") && valued.includes(a.slice(2))) {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      const k = a.slice(2);
      f.vals[k] = [...(f.vals[k] ?? []), v];
    } else if (a.startsWith("--")) f.flags.add(a);
    else f.pos.push(a);
  }
  return f;
}

/** `--tool`, when given: claude or codex. */
export function toolFlag(tool: string | undefined): "claude" | "codex" | undefined {
  if (tool && tool !== "claude" && tool !== "codex") throw new Error("--tool is claude or codex");
  return tool as "claude" | "codex" | undefined;
}
