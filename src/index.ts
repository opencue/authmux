#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { run, flush, Errors } from "@oclif/core";

// Linux: a launcher lives as long as its session. Under the generic name "node" an OOM guard such as earlyoom picks it
// first and takes the session down with it, so give it a name that can be excluded. The command line stays as it is.
if (process.platform === "linux" && process.argv[2] === "parallel" && process.argv.includes("--run")) {
  try { writeFileSync("/proc/self/comm", "authmux-run"); } catch { /* the name is only a convenience */ }
}

void run()
  .then(() => flush())
  .catch(Errors.handle);
