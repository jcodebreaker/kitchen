// Every test file runs with a KITCHEN_HOME of its own unless it sets one: no test writes the person's ~/.kitchen
// (Sous-chef's folder, the repos list, ADR 0049's `kitchen` shims), and the processes a test starts inherit it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.KITCHEN_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-test-home-"));
