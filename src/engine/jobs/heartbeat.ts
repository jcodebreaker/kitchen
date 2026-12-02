// The orchestrator's heartbeat: the dashboard reads when the last wave ran and whether the queue drained.
import fs from "node:fs";
import path from "node:path";
import { kitchenDir, writeAtomic } from "../store.ts";

/** The orchestrator's heartbeat: the last `kitchen job next`. The dashboard reads it. */
export const heartbeatFile = (repo: string) => path.join(kitchenDir(repo), "orchestrator.json");

type Heartbeat = { at: string; pid?: number; drained?: boolean; by?: "run" };
export const readHeartbeat = (repo: string): Heartbeat | null => {
  try {
    return JSON.parse(fs.readFileSync(heartbeatFile(repo), "utf8")) as Heartbeat;
  } catch {
    return null;
  }
};

/** The last wave's heartbeat: `kitchen run`'s plans write it (the dashboard says when the queue last drained). */
export function beat(repo: string, o: { drained?: boolean; by?: "run" } = {}) {
  fs.mkdirSync(kitchenDir(repo), { recursive: true });
  const h: Heartbeat = { at: new Date().toISOString(), pid: process.ppid, drained: !!o.drained, ...(o.by ? { by: o.by } : {}) };
  writeAtomic(heartbeatFile(repo), JSON.stringify(h));
}
