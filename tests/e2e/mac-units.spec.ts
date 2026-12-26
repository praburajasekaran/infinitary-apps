import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { MAC_ONLY_TAG } from "./tags";

/**
 * A diagnostic, never merged: runs what only a Mac proves for this branch.
 * An edited journey runs three rounds, so each round takes one part.
 */
const UNITS = ["src/core/folderWatch.test.ts", "src/core/standby/watchThread.test.ts", "src/core/helper/runForce.test.ts", "src/core/runbooks/runbooks.test.ts", "src/core/pi/customApiFileSource.test.ts"];
const PARTS: [string, string[]][] = [
  ["three rounds of what hosted Linux cannot prove", ["scripts/unit-repeats.ts", "--run", "--base", "origin/main", "--workers", "2"]],
  ["each test against code it should refuse", ["tests/e2e/mac-units/breaks.mjs", process.cwd()]],
  ["the changed readers' own tests on a Mac", ["node_modules/vitest/vitest.mjs", "run", ...UNITS, "--maxWorkers", "2"]],
];
test("what only a Mac proves", { tag: MAC_ONLY_TAG }, () => {
  test.setTimeout(30 * 60_000);
  const count = join(homedir(), "mac-units-round");
  const round = existsSync(count) ? Number(readFileSync(count, "utf8")) : 0;
  writeFileSync(count, `${round + 1}`);
  const [name, args] = PARTS[round] as [string, string[]];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TEST_|PLAYWRIGHT|PW_|NODE_OPTIONS|INFINITARY_)/.test(key)));
  // The runner's checkout holds one commit, and the repeats compare the branch with main.
  const shallow = existsSync(".git/shallow") ? ["--unshallow"] : [];
  spawnSync("git", ["fetch", "-q", "--filter=blob:none", ...shallow, "origin", "+refs/heads/main:refs/remotes/origin/main"], { env, stdio: "inherit" });
  const run = spawnSync(process.execPath, args, { env, encoding: "utf8", maxBuffer: 1 << 28 });
  const out = `${run.stdout}\n${run.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  console.log(`PART ${name}: exit ${run.status}\n${out.slice(-60_000)}\nEND PART`);
  expect(run.status).toBe(0);
});
