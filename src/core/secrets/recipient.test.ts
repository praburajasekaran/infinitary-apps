import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { LoadDemand } from "@shared/load";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonical, sha256 } from "./custody";

const mocks = vi.hoisted(() => ({
  platform: undefined as NodeJS.Platform | undefined,
  spawnOverride: undefined as
    | ((command: string, args: readonly string[], options: SpawnOptions) => ChildProcess)
    | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args?: readonly string[], options?: SpawnOptions) => {
      if (mocks.spawnOverride) {
        return mocks.spawnOverride(command, args ?? [], options ?? {});
      }
      return actual.spawn(command, args ?? [], options ?? {});
    },
  };
});

vi.mock("../platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../platform")>();
  return {
    ...actual,
    hostPlatform: () => mocks.platform ?? actual.hostPlatform(),
  };
});

import {
  elsewhereOperations,
  operationKeys,
  placedOperation,
  prepareRecipient,
  RECIPIENT_VARIABLES,
  recipientBase,
} from "./recipient";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  mocks.platform = undefined;
  mocks.spawnOverride = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("recipient demand binding and process-group launch hooks", () => {
  it.skipIf(process.platform === "win32")(
    "keeps unflagged prepareRecipient, placedOperation, and operationKeys byte-for-byte identical",
    async () => {
      const work = await makeTempDir("inf-recipient-work-");
      const runDir = await makeTempDir("inf-recipient-run-");
      const script = join(work, "run.sh");
      await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

      const prepared = await prepareRecipient(
        {
          argv: ["./run.sh", "--flag"],
          cwd: work,
          env: { API_TOKEN: "prod-api" },
          place: { root: work, project: "repo-alpha" },
        },
        runDir,
        process.env.PATH ?? "/usr/bin:/bin",
      );
      expect("refused" in prepared).toBe(false);
      if ("refused" in prepared) return;

      expect("demand" in prepared.facts).toBe(false);

      const expectedFacts = {
        executable: prepared.facts.executable,
        interpreter: prepared.facts.interpreter,
        argv: ["./run.sh", "--flag"],
        inputs: [],
        cwd: prepared.facts.cwd,
        env: { API_TOKEN: "prod-api" },
        delivery: "environment" as const,
      };
      expect(canonical(prepared.facts)).toBe(canonical(expectedFacts));

      const place = { root: prepared.facts.cwd, named: work, project: "repo-alpha" };
      const keysFromPrepared = operationKeys(prepared.facts, place);
      const keysFromExpected = operationKeys(expectedFacts, place);
      expect(keysFromPrepared).toEqual(keysFromExpected);
      expect(prepared.operation).toBe(keysFromExpected.operation);
      expect(prepared.operations).toEqual(keysFromExpected.operations);

      const placedFromPrepared = placedOperation(prepared.facts, place, posix);
      const placedFromExpected = placedOperation(expectedFacts, place, posix);
      expect(placedFromPrepared).toBeDefined();
      expect(placedFromPrepared).toBe(placedFromExpected);
      expect(sha256(canonical(prepared.facts))).toBe(sha256(canonical(expectedFacts)));
    },
  );

  it.skipIf(process.platform === "win32")(
    "includes demand in facts and placedOperation and changes operationKeys when present",
    async () => {
      const work = await makeTempDir("inf-recipient-demand-work-");
      const runUnflagged = await makeTempDir("inf-recipient-demand-run0-");
      const runDemandA = await makeTempDir("inf-recipient-demand-run1-");
      const runDemandB = await makeTempDir("inf-recipient-demand-run2-");
      const script = join(work, "run.sh");
      await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

      const demandA: LoadDemand = { cpu: 2, memoryBytes: 512 * 1024 * 1024 };
      const demandB: LoadDemand = { cpu: 4, memoryBytes: 512 * 1024 * 1024 };
      const place = { root: work, project: "repo-alpha" };
      const searchPath = process.env.PATH ?? "/usr/bin:/bin";

      const unflagged = await prepareRecipient(
        { argv: ["./run.sh"], cwd: work, env: { API_TOKEN: "prod-api" }, place },
        runUnflagged,
        searchPath,
      );
      const flaggedA = await prepareRecipient(
        { argv: ["./run.sh"], cwd: work, env: { API_TOKEN: "prod-api" }, place, demand: demandA },
        runDemandA,
        searchPath,
      );
      const flaggedB = await prepareRecipient(
        { argv: ["./run.sh"], cwd: work, env: { API_TOKEN: "prod-api" }, place, demand: demandB },
        runDemandB,
        searchPath,
      );

      expect("refused" in unflagged).toBe(false);
      expect("refused" in flaggedA).toBe(false);
      expect("refused" in flaggedB).toBe(false);
      if ("refused" in unflagged || "refused" in flaggedA || "refused" in flaggedB) return;

      // Mutating caller's object after prepareRecipient must not alter bound facts.
      demandA.cpu = 99;
      expect(flaggedA.facts.demand).toEqual({ cpu: 2, memoryBytes: 512 * 1024 * 1024 });
      expect(flaggedB.facts.demand).toEqual({ cpu: 4, memoryBytes: 512 * 1024 * 1024 });

      expect(flaggedA.operation).not.toBe(unflagged.operation);
      expect(flaggedA.operation).not.toBe(flaggedB.operation);
      expect(flaggedA.operations[1]).not.toBe(unflagged.operations[1]);

      const placedPlace = { root: flaggedA.facts.cwd, named: work, project: "repo-alpha" };
      const placedUnflagged = placedOperation(unflagged.facts, placedPlace, posix);
      const placedA = placedOperation(flaggedA.facts, placedPlace, posix);
      const placedB = placedOperation(flaggedB.facts, placedPlace, posix);
      expect(placedA).toBeDefined();
      expect(placedA).not.toBe(placedUnflagged);
      expect(placedA).not.toBe(placedB);

      const elsewhereUnflagged = elsewhereOperations("work-1", unflagged.facts, {
        root: unflagged.facts.cwd,
        project: "repo-alpha",
      });
      const elsewhereA = elsewhereOperations("work-1", flaggedA.facts, {
        root: flaggedA.facts.cwd,
        project: "repo-alpha",
      });
      expect(elsewhereA.operation).toBe(flaggedA.operation);
      expect(elsewhereA.operation).not.toBe(elsewhereUnflagged.operation);
      expect(elsewhereA.operations[1]).not.toBe(elsewhereUnflagged.operations[1]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "spawns in its own POSIX process group (pgid === pid) and fires onSpawn and onExit",
    async () => {
      const work = await makeTempDir("inf-recipient-pgid-work-");
      const runDir = await makeTempDir("inf-recipient-pgid-run-");
      const outFile = join(work, "pgid.txt");
      const script = join(work, "check-pgid.sh");
      await writeFile(
        script,
        `#!/bin/sh\npgid=$(ps -o pgid= -p $$ | tr -d ' ')\nprintf '%s %s' "$$" "$pgid" > "${outFile}"\n`,
        { mode: 0o700 },
      );

      const prepared = await prepareRecipient(
        {
          argv: ["./check-pgid.sh"],
          cwd: work,
          env: { API_TOKEN: "prod-api" },
          demand: { cpu: 1, memoryBytes: 256 * 1024 * 1024 },
        },
        runDir,
        process.env.PATH ?? "/usr/bin:/bin",
      );
      expect("refused" in prepared).toBe(false);
      if ("refused" in prepared) return;

      const events: string[] = [];
      const spawnedPids: number[] = [];
      const result = await prepared.launch(
        { API_TOKEN: Buffer.from("secret-val") },
        process.env,
        () => true,
        () => events.push("launched"),
        {
          ownGroup: true,
          onSpawn: (pid) => {
            events.push("onSpawn");
            spawnedPids.push(pid);
          },
          onExit: () => events.push("onExit"),
        },
      );

      expect(result).toEqual({ exitCode: 0 });
      expect(spawnedPids).toHaveLength(1);
      expect(events).toEqual(["onSpawn", "launched", "onExit"]);

      const [pidText, pgidText] = (await readFile(outFile, "utf8")).trim().split(" ");
      const childPid = Number(pidText);
      const childPgid = Number(pgidText);
      expect(childPid).toBe(spawnedPids[0]);
      expect(childPgid).toBe(childPid);
    },
  );

  it.skipIf(process.platform === "win32")(
    "never fires onSpawn on notStarted (real ENOEXEC and spawn error before spawn)",
    async () => {
      const work = await makeTempDir("inf-recipient-notstarted-work-");
      const runDirA = await makeTempDir("inf-recipient-notstarted-run1-");
      const runDirB = await makeTempDir("inf-recipient-notstarted-run2-");
      // A non-script, non-native binary file that POSIX exec refuses with ENOEXEC.
      const badBin = join(work, "not-a-binary");
      await writeFile(badBin, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]));
      await chmod(badBin, 0o700);

      const preparedA = await prepareRecipient(
        { argv: ["./not-a-binary"], cwd: work, env: {} },
        runDirA,
        process.env.PATH ?? "/usr/bin:/bin",
      );
      expect("refused" in preparedA).toBe(false);
      if ("refused" in preparedA) return;

      const onSpawnA = vi.fn();
      const onExitA = vi.fn();
      const launchedA = vi.fn();
      const resultA = await preparedA.launch({}, process.env, () => true, launchedA, {
        ownGroup: true,
        onSpawn: onSpawnA,
        onExit: onExitA,
      });
      expect(resultA).toHaveProperty("notStarted");
      expect(onSpawnA).not.toHaveBeenCalled();
      expect(onExitA).not.toHaveBeenCalled();
      expect(launchedA).not.toHaveBeenCalled();

      // Also verify async "error" before "spawn" (e.g. ENOENT) never fires onSpawn.
      const script = join(work, "ok.sh");
      await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const preparedB = await prepareRecipient(
        { argv: ["./ok.sh"], cwd: work, env: {} },
        runDirB,
        process.env.PATH ?? "/usr/bin:/bin",
      );
      expect("refused" in preparedB).toBe(false);
      if ("refused" in preparedB) return;

      mocks.spawnOverride = () => {
        const fake = new EventEmitter() as unknown as ChildProcess;
        queueMicrotask(() => {
          const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
          fake.emit("error", err);
        });
        return fake;
      };

      const onSpawnB = vi.fn();
      const onExitB = vi.fn();
      const resultB = await preparedB.launch({}, process.env, () => true, undefined, {
        ownGroup: true,
        onSpawn: onSpawnB,
        onExit: onExitB,
      });
      expect(resultB).toEqual({ notStarted: "ENOENT" });
      expect(onSpawnB).not.toHaveBeenCalled();
      expect(onExitB).not.toHaveBeenCalled();
    },
  );

  it("fires onSpawn synchronously without detached: true on Windows (mocked)", async () => {
    mocks.platform = "win32";
    const work = await makeTempDir("inf-recipient-win-work-");
    const runDir = await makeTempDir("inf-recipient-win-run-");
    const exe = join(work, "tool.exe");
    await writeFile(exe, Buffer.from("MZ-fake-windows-exe"));

    const prepared = await prepareRecipient(
      {
        argv: ["./tool.exe"],
        cwd: work,
        env: { API_TOKEN: "prod-api" },
        demand: { cpu: 2, memoryBytes: 1024 * 1024 * 1024 },
      },
      runDir,
      "C:\\Windows\\System32",
    );
    expect("refused" in prepared).toBe(false);
    if ("refused" in prepared) return;

    let capturedOptions: SpawnOptions | undefined;
    const fakeChild = new EventEmitter() as unknown as ChildProcess;
    Object.defineProperty(fakeChild, "pid", { value: 43210, configurable: true });
    let onSpawnCalledBeforeSpawnEvent = false;
    let spawnEventEmitted = false;

    const onSpawn = vi.fn(() => {
      if (!spawnEventEmitted) onSpawnCalledBeforeSpawnEvent = true;
    });
    const onExit = vi.fn();
    const launched = vi.fn();

    mocks.spawnOverride = (_command, _args, options) => {
      capturedOptions = options;
      queueMicrotask(() => {
        spawnEventEmitted = true;
        fakeChild.emit("spawn");
        queueMicrotask(() => {
          fakeChild.emit("exit", 0, null);
        });
      });
      return fakeChild;
    };

    const result = await prepared.launch(
      { API_TOKEN: Buffer.from("win-secret") },
      { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", INFINITARY_LOAD_HOLD: "leak" },
      () => true,
      launched,
      {
        ownGroup: true,
        onSpawn,
        onExit,
      },
    );

    expect(result).toEqual({ exitCode: 0 });
    expect(capturedOptions?.detached).toBe(false);
    expect(onSpawnCalledBeforeSpawnEvent).toBe(true);
    expect(onSpawn).toHaveBeenCalledTimes(1);
    expect(onSpawn).toHaveBeenCalledWith(43210);
    expect(launched).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(capturedOptions?.env?.API_TOKEN).toBe("win-secret");
    expect(capturedOptions?.env?.INFINITARY_LOAD_HOLD).toBeUndefined();

    // Windows notStarted (pid === undefined + error event): onSpawn must never fire.
    const onSpawnFail = vi.fn();
    const onExitFail = vi.fn();
    mocks.spawnOverride = () => {
      const failed = new EventEmitter() as unknown as ChildProcess;
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        failed.emit("error", err);
      });
      return failed;
    };
    const failedResult = await prepared.launch(
      { API_TOKEN: Buffer.from("win-secret") },
      { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" },
      () => true,
      undefined,
      {
        ownGroup: true,
        onSpawn: onSpawnFail,
        onExit: onExitFail,
      },
    );
    expect(failedResult).toEqual({ notStarted: "ENOENT" });
    expect(onSpawnFail).not.toHaveBeenCalled();
    expect(onExitFail).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "gives recipient ONLY recipientBase variables plus approved secrets with zero INFINITARY_* leakage",
    async () => {
      const work = await makeTempDir("inf-recipient-env-work-");
      const runDir = await makeTempDir("inf-recipient-env-run-");
      const dumpFile = join(work, "env.json");
      const dumpScript = join(work, "dump-env.mjs");
      await writeFile(
        dumpScript,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.env));\n`,
      );

      const prepared = await prepareRecipient(
        {
          argv: [process.execPath, "./dump-env.mjs"],
          cwd: work,
          env: { DEPLOY_TOKEN: "prod-deploy" },
          demand: { cpu: 1, memoryBytes: 128 * 1024 * 1024 },
        },
        runDir,
        process.env.PATH ?? "/usr/bin:/bin",
      );
      expect("refused" in prepared).toBe(false);
      if ("refused" in prepared) return;

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        LANG: "en_US.UTF-8",
        INFINITARY_AXI_SOCKET: "/tmp/axi.sock",
        INFINITARY_AXI_TOKEN: "secret-axi-token",
        INFINITARY_LOAD_HOLD: "hold-1234",
        INFINITARY_TASK_ID: "task-999",
        INFINITARY_EXTRA: "must-not-leak",
        HOST_PRIVATE_KEY: "must-not-leak",
      };

      const expectedBase = recipientBase(hostEnv, process.platform, undefined);
      const result = await prepared.launch(
        { DEPLOY_TOKEN: Buffer.from("approved-secret-value") },
        hostEnv,
        () => true,
        undefined,
        { ownGroup: true },
      );

      expect(result).toEqual({ exitCode: 0 });
      const actualEnv = JSON.parse(await readFile(dumpFile, "utf8")) as Record<string, string>;
      // macOS CoreFoundation injects __CF_USER_TEXT_ENCODING into spawned processes.
      if (process.platform === "darwin") delete actualEnv.__CF_USER_TEXT_ENCODING;

      expect(actualEnv).toEqual({
        ...expectedBase,
        DEPLOY_TOKEN: "approved-secret-value",
      });

      const allowedNames = new Set<string>([...RECIPIENT_VARIABLES, "DEPLOY_TOKEN"]);
      for (const name of Object.keys(actualEnv)) {
        expect(allowedNames.has(name)).toBe(true);
      }
      expect(actualEnv.INFINITARY_AXI_SOCKET).toBeUndefined();
      expect(actualEnv.INFINITARY_AXI_TOKEN).toBeUndefined();
      expect(actualEnv.INFINITARY_LOAD_HOLD).toBeUndefined();
      expect(actualEnv.INFINITARY_TASK_ID).toBeUndefined();
      expect(actualEnv.INFINITARY_EXTRA).toBeUndefined();
      expect(actualEnv.HOST_PRIVATE_KEY).toBeUndefined();
    },
  );
});
