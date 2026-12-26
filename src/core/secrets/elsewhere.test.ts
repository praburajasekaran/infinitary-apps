import { generateKeyPairSync, sign } from "node:crypto";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import type { LoadDemand } from "@shared/load";
import {
  SECRET_APPROVAL_CARD_WORDS,
  SECRET_DEVICE_WORDS,
  SECRETS_WORDS,
  type SecretEntryInput,
} from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { earlierAllow } from "../../../tests/helpers/earlierDecision";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { SecretUsesThere } from "../helper/secretUses";
import type { HostAdmission, HostReservationOutcome, LoadDemandCheck } from "../placed/loadLine";
import { decisionMessage } from "./approvals";
import { ProtectedSecrets } from "./protected";
import type { EndedUseReceipt, UseComputer } from "./requests";
import { SecretsSettings } from "./settings";
import { SecretVault } from "./vault";

// Intent: INF-4207 piece 6, "Secrets from any computer": a crewmate on a
// computer that runs work asks for a use of a secret, Secrets on the home
// decides it with its own card, saved decisions and history, and the approved
// program there receives the value (decision 7). The captain's checks include
// "two approvals at once running the program once". The home and the work
// computer's command are the real owners, joined by the two work requests
// they would send over the work route; custody and the home's confirmation
// are stand-ins, and each program is a real /bin/sh run.
//
// Integration budget (docs/test-cohorts.md): each case starts one or two
// /bin/sh programs through the recipient's private copies; a case took under
// 0.5 s on an Apple silicon Mac.
const BUDGET = { timeout: 10_000 };
const TOKEN = "ghp_invented-elsewhere-token";
const INPUT = {
  ref: "deploy-token",
  label: "Deploy token",
  value: TOKEN,
  expectedVersion: 0,
  expectedRevision: null,
  environment: "Production",
} satisfies SecretEntryInput;
type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;
const BUILD_MAC = { id: "work-mac-1", label: "Build Mac" };
const OTHER_MAC = { id: "work-mac-2", label: "Studio Mac" };
const TASK = "deploy-task";

function home() {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-elsewhere-home-");
  const cards: Raised[] = [];
  const ended: { task: string; receipt: EndedUseReceipt }[] = [];
  /** What each task heard, in order: a use's start and its end. */
  const told: string[] = [];
  const settings = new SecretsSettings({
    open: (initialize) =>
      ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: { available: async () => true, confirm: async () => true },
      }),
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    settled: (task, receipt) => {
      ended.push({ task, receipt });
      told.push(`${task} ended ${receipt.request}`);
    },
    started: (task, request) => {
      told.push(`${task} started ${request}`);
    },
    changed: () => {},
    taskTitle: () => "Deploy the site",
  });
  const click = async (label: string, card = cards.at(-1)) => {
    const effect = card?.actions.find((action) => action.label === label)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error("No trusted action with that label.");
    await settings.decide(effect.arg);
  };
  return { settings, cards, ended, told, click };
}

/**
 * A work computer's Secrets command for the task, reaching the home only
 * through its two work requests, each a call of its own. With `dropped`, the
 * first send of each take is cut off with its connection, still waiting at
 * the home, and the work route asks the same call again.
 */
function workComputer(
  settings: SecretsSettings,
  computer: typeof BUILD_MAC,
  dropped?: Promise<unknown>[],
) {
  const context = { task: TASK, computer };
  let calls = 0;
  return new SecretUsesThere({
    home: {
      list: async () => [],
      use: (input) => settings.elsewhere(context, structuredClone(input)),
      take: (request) => {
        calls += 1;
        const call = `take-${calls}`;
        dropped?.push(settings.take(context, request, call));
        return settings.take(context, request, call);
      },
    },
    runsDir: scratchDir("secrets-elsewhere-runs-"),
    environment: () => ({ PATH: "/usr/bin:/bin" }),
  });
}

/** A program in the task's folder there that appends what it received to a file. */
async function program() {
  const cwd = await realpath(scratchDir("secrets-elsewhere-task-"));
  const out = join(cwd, "received.txt");
  const script = join(cwd, "deploy.sh");
  await writeFile(script, `printf '%s\\n' "$DEPLOY_TOKEN" >> '${out}'\n`);
  const lines = async () =>
    (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return {
    use: (id: string) => ({
      id,
      reason: "Deploy the site",
      cwd,
      argv: ["/bin/sh", script],
      env: { DEPLOY_TOKEN: INPUT.ref },
    }),
    lines,
  };
}

describe("Secrets used from a computer that runs work", () => {
  it(
    "the home's card names the computer, and the approved program there receives the value once",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const there = workComputer(h.settings, BUILD_MAC);
      const run = await program();

      const asked = await there.inject(run.use("deploy"));
      expect(asked.state).toBe("waiting");
      const card = h.cards.at(-1);
      expect(card?.body).toContain(SECRET_APPROVAL_CARD_WORDS.on);
      expect(card?.body).toContain(BUILD_MAC.label);
      // INF-15946: Always allow here reaches any program on any of the person's computers, and the card says so.
      expect(card?.body).toContain(SECRET_APPROVAL_CARD_WORDS.always);
      expect(await run.lines()).toEqual([]);

      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]).toMatchObject({
        task: TASK,
        receipt: { request: asked.request, state: "completed", exitCode: 0 },
      });
      expect(await run.lines()).toEqual([TOKEN]);
      const history = (await h.settings.view()).history.find(
        (one) => one.request === asked.request,
      );
      expect(history).toMatchObject({ state: "completed", computer: BUILD_MAC.label });
      // The values left once: another take there answers how the use ended, never the value.
      expect(
        await h.settings.take({ task: TASK, computer: BUILD_MAC }, asked.request, "take-again"),
      ).toEqual({ state: "completed" });
      expect(
        await h.settings.take({ task: TASK, computer: OTHER_MAC }, asked.request, "take-other"),
      ).toEqual({ state: "unavailable" });
      expect(
        await h.settings.elsewhere(
          { task: "another-task", computer: BUILD_MAC },
          { op: "status", request: asked.request },
        ),
      ).toEqual({ receipt: null });
    },
  );

  // INF-7106: a crewmate told its run waits on the captain heard nothing
  // more until the program ended.
  it(
    "the crewmate hears once that its run started when that computer takes the values, before the end",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const there = workComputer(h.settings, BUILD_MAC);
      const run = await program();
      const asked = await there.inject(run.use("deploy-started"));
      expect(asked.state).toBe("waiting");
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.told).toEqual([
        `${TASK} started ${asked.request}`,
        `${TASK} ended ${asked.request}`,
      ]);
      expect(await run.lines()).toEqual([TOKEN]);
    },
  );

  // A decision an earlier build's Always allow saved for one computer keeps
  // naming that computer alone (INF-15946's plan, part 1: decisions saved
  // before keep matching, and nothing widens them).
  it(
    "a decision saved for one computer does not cover the same program on another",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const build = workComputer(h.settings, BUILD_MAC);
      const studio = workComputer(h.settings, OTHER_MAC);
      const run = await program();

      const first = await build.inject(run.use("deploy-saved"));
      expect(first.state).toBe("waiting");
      const owner = await h.settings.ready();
      if (!owner) throw new Error("Secrets did not open.");
      const save = earlierAllow(owner.protected, first.request);
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      await save();

      const { cwd, argv, env } = run.use("check");
      expect(await build.check({ cwd, argv, env })).toMatchObject({ decision: "allow" });
      expect(await studio.check({ cwd, argv, env })).toMatchObject({ decision: "ask" });

      const cardsBefore = h.cards.length;
      const again = await build.inject(run.use("deploy-again"));
      expect(again.state).not.toBe("waiting");
      await vi.waitFor(() => expect(h.ended).toHaveLength(2));
      expect(h.cards).toHaveLength(cardsBefore);
      expect((await studio.inject(run.use("deploy-elsewhere"))).state).toBe("waiting");
      expect(await run.lines()).toEqual([TOKEN, TOKEN]);
    },
  );

  it(
    "a take the work route asks again after a dropped connection still starts the program, once",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const dropped: Promise<unknown>[] = [];
      const there = workComputer(h.settings, BUILD_MAC, dropped);
      const run = await program();

      // The take waits for the approval while its first send is cut off.
      const asked = await there.inject(run.use("deploy-reconnect"));
      expect(asked.state).toBe("waiting");
      await vi.waitFor(() => expect(dropped).toHaveLength(1));
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]?.receipt).toMatchObject({ state: "completed", exitCode: 0 });
      expect(await run.lines()).toEqual([TOKEN]);
      // The cut-off send was answered the same values, which went nowhere.
      expect(await dropped[0]).toHaveProperty("values");
    },
  );

  it(
    "a use whose values were taken ends unknown once its conversation there is gone",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const context = { task: TASK, computer: BUILD_MAC };
      const there = workComputer(h.settings, BUILD_MAC);
      const cwd = await realpath(scratchDir("secrets-elsewhere-task-"));
      const stop = join(cwd, "stop");
      const started = join(cwd, "started");
      const script = join(cwd, "wait.sh");
      await writeFile(script, `: > '${started}'; while [ ! -f '${stop}' ]; do sleep 0.05; done\n`);
      const asked = await there.inject({
        id: "deploy-gone",
        reason: "Deploy the site",
        cwd,
        argv: ["/bin/sh", script],
        env: { DEPLOY_TOKEN: INPUT.ref },
      });
      // The home's Allow settles only once the use ends.
      const allowed = h.click(SECRETS_WORDS.once);
      // The program started with the values; another call cannot take them now.
      await vi.waitFor(async () => expect(await readFile(started, "utf8")).toBe(""), BUDGET);
      expect(await h.settings.take(context, asked.request, "another-call")).toEqual({
        state: "taken",
      });

      // The program never reports: its computer restarted, or its task closed there for good.
      h.settings.elsewhereGone({ task: "another-task", computer: BUILD_MAC.id });
      h.settings.elsewhereGone({ task: TASK, computer: OTHER_MAC.id });
      expect(h.ended).toEqual([]);
      h.settings.elsewhereGone({ task: TASK, computer: BUILD_MAC.id });
      await allowed;
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]?.receipt.state).toBe("unknown");
      // A report that arrives after that changes nothing.
      const heard = vi.spyOn(h.settings, "elsewhere");
      await writeFile(stop, "");
      await vi.waitFor(() =>
        expect(heard.mock.calls.map(([, input]) => input.op)).toContain("ended"),
      );
      await heard.mock.results.at(-1)?.value;
      expect(h.ended).toHaveLength(1);
      expect(
        (await h.settings.view()).history.find((one) => one.request === asked.request)?.state,
      ).toBe("unknown");
    },
  );

  it(
    "a take left waiting by a computer that restarted spends nothing once its conversation is gone",
    BUDGET,
    async () => {
      const h = home();
      await h.settings.put(INPUT);
      const dropped: Promise<unknown>[] = [];
      const there = workComputer(h.settings, BUILD_MAC, dropped);
      const run = await program();

      const asked = await there.inject(run.use("deploy-restarted"));
      expect(asked.state).toBe("waiting");
      await vi.waitFor(() => expect(dropped).toHaveLength(1));
      // That computer restarted and forgot the take; the home hears it is back.
      h.settings.elsewhereGone({ task: TASK, computer: BUILD_MAC.id });
      expect(await dropped[0]).toEqual({ state: "unavailable" });
      await vi.waitFor(async () =>
        expect(
          (await h.settings.view()).uses.find((one) => one.request === asked.request)?.state,
        ).toBe("cancelled"),
      );
      // A press on the card it raised spends nothing, and the program never ran.
      expect(h.cards.at(-1)?.actions.some((action) => action.label === SECRETS_WORDS.once)).toBe(
        true,
      );
      await expect(h.click(SECRETS_WORDS.once)).resolves.toBeUndefined();
      expect(
        await h.settings.take({ task: TASK, computer: BUILD_MAC }, asked.request, "take-1"),
      ).toEqual({ state: "unavailable" });
      expect(await run.lines()).toEqual([]);
    },
  );

  it("two approvals at once run the program there once", BUDGET, async () => {
    const h = home();
    await h.settings.put(INPUT);
    // A second approver enrolled as a phone or a Mac is: a real P-256 key.
    const DEVICE = "1E0B6C1A-7A44-4C55-8F0B-2B9E3B6F4D21";
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    await h.settings.enroll({ device: DEVICE, label: "Studio Mac", key });
    await h.click(SECRET_DEVICE_WORDS.confirm);
    const there = workComputer(h.settings, BUILD_MAC);
    const run = await program();

    const asked = await there.inject(run.use("deploy-twice"));
    const card = h.cards.find((one) => one.id === `card-secrets-use-${asked.request}`);
    const approvals = await h.settings.approvals(DEVICE);
    const use = approvals.waiting.find((one) => one.request === asked.request);
    if (!use?.nonce || !approvals.home) throw new Error("No challenge for the enrolled device.");
    const signature = sign(
      "sha256",
      Buffer.from(
        decisionMessage({
          home: approvals.home,
          device: DEVICE,
          generation: 1,
          request: use.request,
          digest: use.digest,
          nonce: use.nonce,
          expires: use.expires,
        }),
      ),
      { key: pair.privateKey, dsaEncoding: "der" },
    ).toString("base64");

    await Promise.all([
      h.click(SECRETS_WORDS.once, card),
      h.settings.decideRemotely({
        kind: "allow",
        request: use.request,
        device: DEVICE,
        generation: 1,
        nonce: use.nonce,
        signature,
      }),
    ]);
    await vi.waitFor(() => expect(h.ended).toHaveLength(1));
    expect(h.ended[0]?.receipt.state).toBe("completed");
    expect(await run.lines()).toEqual([TOKEN]);
    expect(
      (await h.settings.view()).history.filter((one) => one.request === asked.request),
    ).toHaveLength(1);
  });
});

const DEMAND: LoadDemand = { cpu: 2, memoryBytes: 512 * 1024 * 1024 };

/** Controlled work-computer LoadLine stand-in that records every check, reservation, attach, exit, and release. */
function controlledLoad(checkResult: LoadDemandCheck = { admit: true, status: "ready" }) {
  const reservations: {
    taskId: string;
    demand: LoadDemand;
    signal?: AbortSignal;
    admit: () => void;
    refuse: (reason: "cancelled" | "moving" | "exceeds-computer" | "unavailable") => void;
    settled: boolean;
    attachedPids: number[];
    exitedCount: number;
    released: { why: string; ending?: "cancelled" | "left" }[];
  }[] = [];
  const load = {
    checkDemand: vi.fn((_taskId: string, _demand: LoadDemand): LoadDemandCheck => checkResult),
    reserveHost: vi.fn(
      (taskId: string, demand: LoadDemand, signal?: AbortSignal): Promise<HostReservationOutcome> =>
        new Promise((resolve) => {
          const entry = {
            taskId,
            demand,
            ...(signal ? { signal } : {}),
            settled: false,
            attachedPids: [] as number[],
            exitedCount: 0,
            released: [] as { why: string; ending?: "cancelled" | "left" }[],
            admit: () => {
              if (entry.settled) return;
              entry.settled = true;
              const admission: HostAdmission = {
                id: `hold-${reservations.length}`,
                attach: async (pid) => {
                  entry.attachedPids.push(pid);
                },
                exited: () => {
                  entry.exitedCount += 1;
                },
                release: (why, ending) => {
                  entry.released.push({ why, ...(ending ? { ending } : {}) });
                },
              };
              resolve({ admitted: true, admission });
            },
            refuse: (reason: "cancelled" | "moving" | "exceeds-computer" | "unavailable") => {
              if (entry.settled) return;
              entry.settled = true;
              resolve({ admitted: false, reason });
            },
          };
          reservations.push(entry);
          if (signal?.aborted) {
            entry.refuse("cancelled");
            return;
          }
          signal?.addEventListener("abort", () => entry.refuse("cancelled"), { once: true });
        }),
    ),
  };
  return { load, reservations };
}

function homeWithCustodySpy() {
  const custody = disposableCustody();
  const vaultOpen = vi.spyOn(SecretVault.prototype, "open");
  const dir = scratchDir("secrets-elsewhere-load-home-");
  const cards: Raised[] = [];
  const ended: { task: string; receipt: EndedUseReceipt }[] = [];
  const settings = new SecretsSettings({
    open: (initialize) =>
      ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: { available: async () => true, confirm: async () => true },
      }),
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    settled: (task, receipt) => {
      ended.push({ task, receipt });
    },
    changed: () => {},
    taskTitle: () => "Deploy the site",
  });
  const click = async (label: string, card = cards.at(-1)) => {
    const effect = card?.actions.find((action) => action.label === label)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error(`No trusted action with label "${label}".`);
    await settings.decide(effect.arg);
  };
  const journalKinds = async () => {
    const raw = await readFile(join(dir, "history.jsonl"), "utf8").catch(() => "");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const parsed = JSON.parse(line) as { kind?: string; entry?: { kind?: string } };
        return parsed.entry?.kind ?? parsed.kind ?? "";
      });
  };
  return {
    settings,
    cards,
    ended,
    click,
    journalKinds,
    vaultReads: () => vaultOpen.mock.calls.length,
  };
}

function workComputerWithLoad(
  settings: SecretsSettings,
  computer: UseComputer,
  options: {
    load?: ReturnType<typeof controlledLoad>["load"];
    takesLoadAdmission?: boolean;
    takesCheckedAgain?: boolean;
  },
) {
  const context = { task: TASK, computer };
  let calls = 0;
  const ops: string[] = [];
  const runsDir = scratchDir("secrets-elsewhere-load-runs-");
  const there = new SecretUsesThere({
    taskId: TASK,
    ...(options.load ? { load: options.load } : {}),
    takesLoadAdmission: () => options.takesLoadAdmission ?? true,
    takesCheckedAgain: () => options.takesCheckedAgain ?? true,
    home: {
      list: async () => [],
      use: (input, signal) => {
        ops.push(input.op);
        const call = settings.elsewhere(context, structuredClone(input));
        if (!signal) return call;
        if (signal.aborted) return Promise.reject(new Error("aborted"));
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          call.then(
            (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      },
      take: (request) => {
        ops.push("take");
        calls += 1;
        return settings.take(context, request, `take-${calls}`);
      },
    },
    runsDir,
    environment: () => ({ PATH: "/usr/bin:/bin" }),
  });
  return { there, ops, runsDir };
}

describe("placed Secrets with secret-load-admission", () => {
  const ADMIT_MAC: UseComputer = { ...BUILD_MAC, inPlace: true, loadAdmission: true };

  it(
    "queues on the work computer's LoadLine after approval with Home vault closed and accounts for the process group",
    BUDGET,
    async () => {
      const h = homeWithCustodySpy();
      await h.settings.put(INPUT);
      const vaultReadsBefore = h.vaultReads();
      const ctrl = controlledLoad({ admit: true, status: "ready" });
      const { there, ops } = workComputerWithLoad(h.settings, ADMIT_MAC, { load: ctrl.load });

      const cwd = await realpath(scratchDir("secrets-elsewhere-load-task-"));
      const out = join(cwd, "out.txt");
      const script = join(cwd, "run.sh");
      await writeFile(
        script,
        `pgid=$(ps -o pgid= -p $$ | tr -d ' ')\nprintf '%s %s %s\\n' "$DEPLOY_TOKEN" "$$" "$pgid" > '${out}'\n`,
      );
      const input = {
        id: "placed-load-1",
        reason: "Run heavy deploy",
        cwd,
        argv: ["/bin/sh", script],
        env: { DEPLOY_TOKEN: INPUT.ref },
        demand: DEMAND,
      };

      // Non-reserving check reports demand + load without touching reserveHost.
      const checked = await there.check({
        cwd: input.cwd,
        argv: input.argv,
        env: input.env,
        demand: DEMAND,
      });
      expect(checked).toMatchObject({
        decision: "ask",
        demand: DEMAND,
        load: { admit: true, status: "ready" },
      });
      expect(ctrl.load.reserveHost).not.toHaveBeenCalled();

      // Inject raises card; zero LoadLine reservation while waiting for approval.
      const asked = await there.inject(input);
      expect(asked.state).toBe("waiting");
      expect(ctrl.reservations).toHaveLength(0);

      // Approve on Home: Work computer enters LoadLine queue; Home vault stays closed and consumed is unwritten.
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(ctrl.reservations).toHaveLength(1));
      expect(ctrl.reservations[0]?.taskId).toBe(TASK);
      expect(ctrl.reservations[0]?.demand).toEqual(DEMAND);
      expect(await h.journalKinds()).not.toContain("consumed");
      expect(h.vaultReads()).toBe(vaultReadsBefore);
      expect(ops).not.toContain("take");

      // Admit on Work computer: takes values, spawns in own process group (pgid === pid), attaches & exits.
      ctrl.reservations[0]?.admit();
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]).toMatchObject({
        task: TASK,
        receipt: { request: asked.request, state: "completed", exitCode: 0 },
      });
      expect(await h.journalKinds()).toContain("consumed");
      expect(ctrl.reservations[0]?.attachedPids).toHaveLength(1);
      expect(ctrl.reservations[0]?.exitedCount).toBe(1);
      expect(ctrl.reservations[0]?.released).toEqual([]);
      const [token, pid, pgid] = (await readFile(out, "utf8")).trim().split(" ");
      expect(token).toBe(TOKEN);
      expect(Number(pid)).toBe(ctrl.reservations[0]?.attachedPids[0]);
      expect(pgid).toBe(pid);
    },
  );

  it(
    "preserves demand across bindInPlace when Allow for this task is clicked on the approval card",
    BUDGET,
    async () => {
      const h = homeWithCustodySpy();
      await h.settings.put(INPUT);
      const ctrl = controlledLoad({ admit: true, status: "ready" });
      const { there } = workComputerWithLoad(h.settings, ADMIT_MAC, { load: ctrl.load });

      const cwd = await realpath(scratchDir("secrets-elsewhere-inplace-"));
      const out = join(cwd, "out.txt");
      const sibling = join(cwd, "sibling.txt");
      await writeFile(sibling, "beside-script");
      const script = join(cwd, "run.sh");
      await writeFile(
        script,
        `dir=$(dirname "$0")\nprintf '%s:%s\\n' "$DEPLOY_TOKEN" "$(cat "$dir/sibling.txt")" > '${out}'\n`,
      );
      const asked = await there.inject({
        id: "placed-inplace-load",
        reason: "Run in place with demand",
        cwd,
        argv: ["/bin/sh", script],
        env: { DEPLOY_TOKEN: INPUT.ref },
        demand: DEMAND,
      });
      expect(asked.state).toBe("waiting");
      await h.click(SECRETS_WORDS.task);
      await vi.waitFor(() => expect(ctrl.reservations).toHaveLength(1));
      ctrl.reservations[0]?.admit();
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]?.receipt).toMatchObject({ state: "completed", exitCode: 0 });
      expect((await readFile(out, "utf8")).trim()).toBe(`${TOKEN}:beside-script`);
      expect(ctrl.reservations[0]?.attachedPids).toHaveLength(1);
      expect(ctrl.reservations[0]?.exitedCount).toBe(1);
    },
  );

  it(
    "releases LoadLine and settles invalidated without opening vault when bound file changes before admission",
    BUDGET,
    async () => {
      const h = homeWithCustodySpy();
      await h.settings.put(INPUT);
      const vaultReadsBefore = h.vaultReads();
      const ctrl = controlledLoad({ admit: true, status: "ready" });
      const { there, ops, runsDir } = workComputerWithLoad(h.settings, ADMIT_MAC, {
        load: ctrl.load,
      });

      const cwd = await realpath(scratchDir("secrets-elsewhere-recheck-"));
      const script = join(cwd, "run.sh");
      await writeFile(script, "echo ok\n");
      const asked = await there.inject({
        id: "placed-recheck-fail",
        reason: "Run with recheck",
        cwd,
        argv: ["/bin/sh", script],
        env: { DEPLOY_TOKEN: INPUT.ref },
        demand: DEMAND,
      });
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(ctrl.reservations).toHaveLength(1));

      // Remove the bound private copy while queued in Work LoadLine so local recipient.check() fails.
      await rm(runsDir, { recursive: true, force: true });
      ctrl.reservations[0]?.admit();

      await vi.waitFor(async () =>
        expect(
          (await h.settings.view()).uses.find((one) => one.request === asked.request)?.state,
        ).toBe("invalidated"),
      );
      expect(ctrl.reservations[0]?.released).toHaveLength(1);
      expect(ctrl.reservations[0]?.attachedPids).toEqual([]);
      expect(ops).not.toContain("take");
      expect(await h.journalKinds()).not.toContain("consumed");
      expect(h.vaultReads()).toBe(vaultReadsBefore);
    },
  );

  for (const mode of ["home", "work", "close", "elsewhereGone"] as const)
    it(
      `cancelling while queued in Work LoadLine (${mode}) releases reservation without opening vault or writing consumed`,
      BUDGET,
      async () => {
        const h = homeWithCustodySpy();
        await h.settings.put(INPUT);
        const vaultReadsBefore = h.vaultReads();
        const ctrl = controlledLoad({ admit: true, status: "ready" });
        const { there } = workComputerWithLoad(h.settings, ADMIT_MAC, { load: ctrl.load });
        const run = await program();

        const asked = await there.inject({ ...run.use(`cancel-${mode}`), demand: DEMAND });
        expect(asked.state).toBe("waiting");
        await h.click(SECRETS_WORDS.once);
        await vi.waitFor(() => expect(ctrl.reservations).toHaveLength(1));

        if (mode === "home") {
          const owner = await h.settings.ready();
          await owner?.requests.cancel(asked.request);
        } else if (mode === "work") {
          await there.cancel(asked.request);
        } else if (mode === "close") {
          there.close();
        } else {
          h.settings.elsewhereGone({ task: TASK, computer: ADMIT_MAC.id });
        }

        await vi.waitFor(() => expect(ctrl.reservations[0]?.settled).toBe(true));
        await vi.waitFor(async () =>
          expect(
            (await h.settings.view()).uses.find((one) => one.request === asked.request)?.state,
          ).toBe("cancelled"),
        );
        expect(await h.journalKinds()).not.toContain("consumed");
        expect(h.vaultReads()).toBe(vaultReadsBefore);
        expect(await run.lines()).toEqual([]);
      },
    );

  it(
    "fails closed in both directions when either peer lacks secret-load-admission while undeclared runs still succeed",
    BUDGET,
    async () => {
      const h = homeWithCustodySpy();
      await h.settings.put(INPUT);
      const ctrl = controlledLoad({ admit: true, status: "ready" });
      const run = await program();
      const baseUse = run.use("compat-check");

      // 1. Older Home (takesLoadAdmission: false) + newer Work computer
      const { there: olderHome } = workComputerWithLoad(h.settings, ADMIT_MAC, {
        load: ctrl.load,
        takesLoadAdmission: false,
      });
      expect(
        await olderHome.check({
          cwd: baseUse.cwd,
          argv: baseUse.argv,
          env: baseUse.env,
          demand: DEMAND,
        }),
      ).toEqual({ problem: "unavailable" });
      expect(
        await olderHome.inject({ ...baseUse, id: "older-home-demand", demand: DEMAND }),
      ).toEqual({ request: "older-home-demand", state: "unavailable" });
      // Undeclared run still succeeds against older Home.
      expect(
        await olderHome.check({ cwd: baseUse.cwd, argv: baseUse.argv, env: baseUse.env }),
      ).toMatchObject({ decision: "ask" });

      // 2. Newer Home + older Work computer (computer.loadAdmission omitted)
      const { there: olderWork } = workComputerWithLoad(h.settings, BUILD_MAC, {
        load: ctrl.load,
        takesLoadAdmission: true,
      });
      expect(
        await olderWork.check({
          cwd: baseUse.cwd,
          argv: baseUse.argv,
          env: baseUse.env,
          demand: DEMAND,
        }),
      ).toEqual({ problem: "unavailable" });
      expect(
        await olderWork.inject({ ...baseUse, id: "older-work-demand", demand: DEMAND }),
      ).toEqual({ request: "older-work-demand", state: "unavailable" });
      // Undeclared run still succeeds against older Work computer.
      const ok = await olderWork.inject({ ...baseUse, id: "older-work-plain" });
      expect(ok.state).toBe("waiting");
      await h.click(SECRETS_WORDS.once);
      await vi.waitFor(() => expect(h.ended).toHaveLength(1));
      expect(h.ended[0]?.receipt).toMatchObject({ state: "completed", exitCode: 0 });
    },
  );
});
