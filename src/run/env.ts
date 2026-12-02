// What the agent sessions and runs Kitchen starts inherit of its environment.
import path from "node:path";

/** ADR 0046: what a run started from Sous-chef's session must not inherit: its marker and its `kitchen` shim. */
export function withoutSousChef(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e = { ...env };
  for (const k of ["KITCHEN_SOUS_CHEF", "KITCHEN_SOUS_CHEF_WRITABLE", "KITCHEN_SOUS_CHEF_REPOS", "KITCHEN_SOUS_CHEF_SAID"]) delete e[k];
  if (e.PATH)
    e.PATH = e.PATH.split(path.delimiter)
      .filter((d) => !/[\\/]sous-chef[\\/]bin$/.test(d))
      .join(path.delimiter);
  return e;
}

/** Never handed to the session: Kitchen's own git and gh calls use the person's stored logins. */
export const SCRUBBED = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITHUB_PAT", "NPM_TOKEN"];

export function scrubbedEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutSousChef(parent);
  for (const k of SCRUBBED) delete env[k];
  // A session Kitchen started: a `kitchen run` inside it refuses, and a verb inside it wakes no other run.
  return { ...env, KITCHEN_ORCHESTRATOR: "1" };
}
