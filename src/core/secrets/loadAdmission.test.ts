import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import type { ResourceObservation } from "@shared/resources";
import { SECRET_APPROVAL_CARD_WORDS, SECRET_CHECKED_WORDS, SECRETS_WORDS } from "@shared/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { LoadLine } from "../placed/loadLine";
import { processRoots } from "../placed/processRoots";
import { checkedFacts, secretApprovalBody, secretAskOf, secretRowsBody } from "./approvalCard";
import type { FreshAuthentication } from "./approvals";
import { checkWords } from "./commandWords";
import { ProtectedSecrets } from "./protected";
import { receiptView } from "./receiptView";
import { SecretRequests } from "./requests";
import { SecretsSettings } from "./settings";
import { SecretVault } from "./vault";

const TOKEN = "ghp_inventedLoadAdmissionToken7Q2xV9mK4tR8wL1nB6cZ3";

const presentPerson: FreshAuthentication = {
  available: async () => true,
  confirm: async () => true,
};

const environment = () =>
  hostEnv({
    INFINITARY_AXI_CHANNEL: "/tmp/should-not-leak/task.key",
    INFINITARY_LOAD_HOLD: "should-not-leak-hold",
    AWS_SECRET_ACCESS_KEY: "should-not-leak-aws",
  });

const sampledReading = (
  overrides: Partial<Extract<ResourceObservation, { status: "sampled" }>> = {},
): Extract<ResourceObservation, { status: "sampled" }> => ({
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 2000,
  cpu: { logicalCpus: 4, idleFraction: 1 },
  memory: {
    totalBytes: 8 * 1024 ** 3,
    freeBytes: 6 * 1024 ** 3,
    availableBytes: 6 * 1024 ** 3,
    memoryPressure: "normal",
  },
  ...overrides,
});

const lines: LoadLine[] = [];
afterEach(() => {
  for (const line of lines.splice(0)) line.dispose();
  vi.restoreAllMocks();
});

function makeLoadLine(stateFile = join(scratchDir("secrets-load-"), "holds.json")) {
  let now = 1_000;
  const movingTasks = new Set<string>();
  const line = new LoadLine({
    stateFile,
    now: () => now,
    moving: () => movingTasks,
  });
  lines.push(line);
  line.observe(sampledReading(), null);
  return {
    line,
    stateFile,
    movingTasks,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeProject(scriptBody: string, executable = false) {
  const dir = realpathSync(scratchDir("secrets-load-project-"));
  mkdirSync(join(dir, "scripts"));
  const scriptPath = join(dir, "scripts", "run.sh");
  writeFileSync(scriptPath, scriptBody);
  if (executable) chmodSync(scriptPath, 0o755);
  return { dir, scriptPath };
}

async function makeOwner(load?: LoadLine) {
  const dir = scratchDir("secrets-load-owner-");
  const custody = disposableCustody();
  const backend = await ProtectedSecrets.open({
    dir,
    custody,
    authentication: presentPerson,
    environment,
    initialize: true,
    ...(load ? { load } : {}),
  });
  expect(backend.availability).toBe("available");
  await backend.putSecret("staging-token", "Staging token", Buffer.from(TOKEN), {
    discoverable: true,
  });
  return { dir, custody, backend, requests: new SecretRequests(backend) };
}

async function approveLocally(
  backend: ProtectedSecrets,
  requests: SecretRequests,
  request: string,
  until: "ended" | "started" | "launched" = "ended",
) {
  const pending = requests.pending(request);
  if (!pending) throw new Error("not waiting");
  const proof = await backend.confirmUse(request, pending.digest, pending.expires, "Approve run");
  if (!proof) throw new Error("confirmation failed");
  return requests.approve(request, proof, until);
}

describe("Secrets optional host-side LoadLine admission", () => {
  it("reports non-reserving check statuses without mutating LoadLine holds or journal", async () => {
    const { line, stateFile, movingTasks } = makeLoadLine();
    const { requests } = await makeOwner(line);
    const { dir } = makeProject("#!/bin/sh\nexit 0\n");
    const demand = { cpu: 2, memoryBytes: 512 * 1024 ** 2 };
    const baseInput = {
      env: { TOKEN: "staging-token" },
      argv: ["/bin/sh", "scripts/run.sh"],
      cwd: dir,
      demand,
    };

    const ready = await requests.check(baseInput, { task: "task-1" });
    expect("decision" in ready && ready.load).toEqual({ admit: true, status: "ready" });
    expect("decision" in ready && ready.demand).toEqual(demand);
    expect(checkWords(ready)).toContain("admit this resource demand now");
    expect(line.snapshot().runs).toHaveLength(0);
    expect(existsSync(stateFile)).toBe(false);

    // Exceeds installed memory
    const tooBig = await requests.check(
      { ...baseInput, demand: { cpu: 2, memoryBytes: 16 * 1024 ** 3 } },
      { task: "task-1" },
    );
    expect("decision" in tooBig && tooBig.load).toMatchObject({
      admit: false,
      status: "exceeds-computer",
    });
    expect(checkWords(tooBig)).toContain("exceeds this computer's installed memory");

    // Pressure
    line.observe(
      sampledReading({
        sequence: 2,
        memory: {
          totalBytes: 8 * 1024 ** 3,
          freeBytes: 1 * 1024 ** 3,
          availableBytes: 1 * 1024 ** 3,
          memoryPressure: "critical",
        },
      }),
      null,
    );
    const pressure = await requests.check(baseInput, { task: "task-1" });
    expect("decision" in pressure && pressure.load).toMatchObject({
      admit: true,
      status: "pressure",
    });
    expect(checkWords(pressure)).toContain("memory pressure is high");

    // Moving
    line.observe(sampledReading({ sequence: 3 }), null);
    movingTasks.add("task-1");
    const moving = await requests.check(baseInput, { task: "task-1" });
    expect("decision" in moving && moving.load).toEqual({ admit: false, status: "moving" });
    expect(checkWords(moving)).toContain("moving between computers");
    movingTasks.delete("task-1");

    // Would-wait (capacity) when a reservation fills the line
    const blocker = await line.reserveHost("other-task", {
      cpu: 4,
      memoryBytes: 4 * 1024 ** 3,
    });
    expect(blocker.admitted).toBe(true);
    const waiting = await requests.check(baseInput, { task: "task-1" });
    expect("decision" in waiting && waiting.load).toMatchObject({
      admit: true,
      status: "would-wait",
      reason: "capacity",
    });
    expect(checkWords(waiting)).toContain("queue this run after approval");
    if (blocker.admitted) blocker.admission.release("done", "left");

    // Without a LoadLine configured, check with demand fails closed
    const noLoad = await makeOwner(undefined);
    expect(await noLoad.requests.check(baseInput, { task: "task-1" })).toEqual({
      problem: "unavailable",
    });
  });

  it("shows declared demand on approval cards and checkedFacts, binds it in digest, and fails closed on exceeds-computer during inject", async () => {
    const { line } = makeLoadLine();
    const { backend, requests } = await makeOwner(line);
    const { dir } = makeProject("#!/bin/sh\nexit 0\n");

    // Exceeds installed memory fails closed immediately before raising a card.
    const refused = await requests.inject(
      {
        id: "too-big",
        reason: "Too big for this machine",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 2, memoryBytes: 16 * 1024 ** 3 },
      },
      { task: "task-1" },
    );
    expect(refused.state).toBe("unavailable");
    expect(backend.describe(refused.request)).toBeUndefined();

    const demandA = { cpu: 2, memoryBytes: 512 * 1024 ** 2 };
    const demandB = { cpu: 4, memoryBytes: 512 * 1024 ** 2 };
    const reqA = await requests.inject(
      {
        id: "run-a",
        reason: "Run A",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: demandA,
      },
      { task: "task-1" },
    );
    const reqB = await requests.inject(
      {
        id: "run-b",
        reason: "Run A",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: demandB,
      },
      { task: "task-1" },
    );
    expect(reqA.state).toBe("waiting");
    expect(reqB.state).toBe("waiting");
    expect(requests.pending(reqA.request)?.digest).not.toBe(requests.pending(reqB.request)?.digest);

    const descA = backend.describe(reqA.request);
    expect(descA?.facts.demand).toEqual(demandA);
    if (!descA) throw new Error("expected description");
    const facts = checkedFacts(descA.facts, descA.secrets);
    expect(facts).toContainEqual({
      name: SECRET_CHECKED_WORDS.resources,
      value: SECRET_CHECKED_WORDS.resourcesValue(demandA),
    });

    const use = receiptView({ protected: backend, requests }, reqA);
    const ask = secretAskOf(backend, reqA.request, "Build task");
    const body = secretApprovalBody(use, ask, use.secrets);
    expect(body).toContain(SECRET_APPROVAL_CARD_WORDS.resources);
    expect(body).toContain(SECRET_APPROVAL_CARD_WORDS.resourcesValue(demandA));

    const rowsBody = secretRowsBody(
      [{ use, ask, joined: false }],
      use.secrets,
      undefined,
      "here",
      [],
      { task: true, always: true },
      false,
    );
    expect(rowsBody).toContain(SECRET_APPROVAL_CARD_WORDS.resourcesValue(demandA));
  });

  it("reserves nothing while waiting approval, keeps vault closed and unconsumed while queued, and reconciles cleanly on restart", async () => {
    const { line, stateFile } = makeLoadLine();
    const { dir: ownerDir, custody, backend, requests } = await makeOwner(line);
    const { dir } = makeProject("#!/bin/sh\nexit 0\n");
    const openSpy = vi.spyOn(SecretVault.prototype, "open");

    // Fill capacity so the approved Secrets run will queue in LoadLine.
    const blocker = await line.reserveHost("blocker-task", {
      cpu: 4,
      memoryBytes: 4 * 1024 ** 3,
    });
    expect(blocker.admitted).toBe(true);

    const req = await requests.inject(
      {
        id: "queued-1",
        reason: "Heavy script",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
      },
      { task: "task-1" },
    );
    expect(req.state).toBe("waiting");
    // Approval pending -> zero LoadLine reservation for task-1.
    expect(line.snapshot().runs.filter((run) => run.taskId === "task-1")).toHaveLength(0);

    await approveLocally(backend, requests, req.request, "started");
    await vi.waitFor(() => {
      expect(
        line.snapshot().runs.some((run) => run.taskId === "task-1" && run.state === "waiting"),
      ).toBe(true);
    });
    expect(requests.status(req.request)?.state).toBe("executing");
    expect(requests.canCancel(req.request)).toBe(true);
    // While queued: zero vault.open, zero consumed journal lines, zero holds.json persistence.
    expect(openSpy).not.toHaveBeenCalled();
    expect(existsSync(stateFile)).toBe(false);

    // Simulated restart reconciles the unconsumed queued run as invalidated with no phantom holds.
    const reopened = await ProtectedSecrets.open({
      dir: ownerDir,
      custody,
      authentication: presentPerson,
      environment,
    });
    const reconciled = reopened.restored().find((item) => item.receipt.request === req.request);
    expect(reconciled?.receipt.state).toBe("invalidated");
    expect(existsSync(stateFile)).toBe(false);

    // Clean up queued waiter before test exit.
    await requests.cancel(req.request);
    if (blocker.admitted) blocker.admission.release("done", "left");
  });

  it("revalidates vault rotation and bound file changes after LoadLine admission", async () => {
    const { line } = makeLoadLine();
    const { backend, requests } = await makeOwner(line);
    const { dir, scriptPath } = makeProject("#!/bin/sh\nexit 0\n");

    // 1. Vault rotation while queued -> invalidated after admission
    const blocker1 = await line.reserveHost("blocker-1", { cpu: 4, memoryBytes: 4 * 1024 ** 3 });
    expect(blocker1.admitted).toBe(true);
    const req1 = await requests.inject(
      {
        id: "rotate-while-queued",
        reason: "Rotate test",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
      },
      { task: "task-1" },
    );
    await approveLocally(backend, requests, req1.request, "started");
    await vi.waitFor(() =>
      expect(line.snapshot().runs.some((r) => r.taskId === "task-1" && r.state === "waiting")).toBe(
        true,
      ),
    );
    await backend.putSecret("staging-token", "Staging token", Buffer.from("rotated-token-value"), {
      discoverable: true,
    });
    if (blocker1.admitted) blocker1.admission.release("done", "left");
    await vi.waitFor(() => expect(requests.status(req1.request)?.state).toBe("invalidated"));
    // LoadLine capacity was released after invalidation.
    expect(line.snapshot().runs).toHaveLength(0);

    // 2. Bound file modified while queued (in-place Always allowed) -> invalidated after admission
    const blocker2 = await line.reserveHost("blocker-2", { cpu: 4, memoryBytes: 4 * 1024 ** 3 });
    expect(blocker2.admitted).toBe(true);
    const req2 = await requests.inject(
      {
        id: "modify-while-queued",
        reason: "File change test",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
      },
      { task: "task-1" },
    );
    // Grant Allow for this task on the card so it will bindInPlace on execution.
    const pending2 = requests.pending(req2.request);
    if (!pending2) throw new Error("expected pending");
    const taskProof = await backend.confirmTaskUse(
      req2.request,
      pending2.digest,
      pending2.expires,
      "Allow for task",
    );
    if (!taskProof) throw new Error("expected task proof");
    await requests.approve(req2.request, taskProof, "started");
    await vi.waitFor(() =>
      expect(line.snapshot().runs.some((r) => r.taskId === "task-1" && r.state === "waiting")).toBe(
        true,
      ),
    );
    writeFileSync(scriptPath, "#!/bin/sh\necho tampered\nexit 0\n");
    if (blocker2.admitted) blocker2.admission.release("done", "left");
    await vi.waitFor(() => expect(requests.status(req2.request)?.state).toBe("invalidated"));
    expect(line.snapshot().runs).toHaveLength(0);
  });

  it("supports Always allow card click while queued, fails closed if later revoked, and preserves demand on Allow for this task", async () => {
    const { line } = makeLoadLine();
    const ownerDir = scratchDir("secrets-settings-load-");
    const custody = disposableCustody();
    const { dir } = makeProject("#!/bin/sh\nexit 0\n");
    const cards: Array<Omit<Card, "author" | "priority" | "status" | "createdAt">> = [];
    const settled = new Map<string, string>();
    const settings = new SecretsSettings({
      open: async (initialize) => {
        const opened = await ProtectedSecrets.open({
          dir: ownerDir,
          custody,
          authentication: presentPerson,
          environment,
          initialize,
          load: line,
        });
        if (initialize) {
          await opened.putSecret("staging-token", "Staging token", Buffer.from(TOKEN), {
            discoverable: true,
          });
        }
        return opened;
      },
      raise: (card) => cards.push(card),
      withdraw: () => {},
      settled: (_task, receipt) => {
        settled.set(receipt.request, receipt.state);
      },
      changed: () => {},
    });
    // Initialize vault
    await settings.ready(true);
    const cmd = settings.commandFor({ task: "task-always" });

    const press = async (label: string) => {
      const card = cards.at(-1);
      const effect = card?.actions.find((a) => a.label === label)?.effect;
      if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
        throw new Error(`Missing action ${label}`);
      await settings.decide(effect.arg);
    };

    // 1. Always allow while queued: saves immediately, passes post-admission revalidation!
    const blocker1 = await line.reserveHost("blocker-always", {
      cpu: 4,
      memoryBytes: 4 * 1024 ** 3,
    });
    expect(blocker1.admitted).toBe(true);
    const req1 = await cmd.inject({
      id: "always-queued-1",
      reason: "Heavy always run",
      env: { TOKEN: "staging-token" },
      argv: ["/bin/sh", "scripts/run.sh"],
      cwd: dir,
      demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
    });
    expect(req1.state).toBe("waiting");
    await press(SECRETS_WORDS.always);
    // Card click returned promptly while queued in LoadLine.
    expect(
      line.snapshot().runs.some((r) => r.taskId === "task-always" && r.state === "waiting"),
    ).toBe(true);
    if (blocker1.admitted) blocker1.admission.release("done", "left");
    await vi.waitFor(() => expect(settled.get(req1.request)).toBe("completed"));

    // 2. Subsequent run starts via Always allowed, queues in LoadLine, and fails closed if Always allowed is turned off while queued.
    const blocker2 = await line.reserveHost("blocker-revoke", {
      cpu: 4,
      memoryBytes: 4 * 1024 ** 3,
    });
    expect(blocker2.admitted).toBe(true);
    const req2 = await cmd.inject({
      id: "always-revoked-2",
      reason: "Heavy always revoked",
      env: { TOKEN: "staging-token" },
      argv: ["/bin/sh", "scripts/run.sh"],
      cwd: dir,
      demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
    });
    await vi.waitFor(() =>
      expect(
        line.snapshot().runs.some((r) => r.taskId === "task-always" && r.state === "waiting"),
      ).toBe(true),
    );
    // Turn off Always allowed while queued.
    const askedOff = (await settings.action({ kind: "always-off", ref: "staging-token" })).question;
    if (!askedOff) throw new Error("expected always-off question");
    await settings.action({ kind: "answer", pass: askedOff.confirm.pass });
    if (blocker2.admitted) blocker2.admission.release("done", "left");
    await vi.waitFor(() => expect(settled.get(req2.request)).toBe("invalidated"));

    // 3. Allow for this task preserves demand during boundInPlace and runs cleanly!
    const req3 = await cmd.inject({
      id: "task-in-place-3",
      reason: "Allow for this task with demand",
      env: { TOKEN: "staging-token" },
      argv: ["/bin/sh", "scripts/run.sh"],
      cwd: dir,
      demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
    });
    expect(req3.state).toBe("waiting");
    await press(SECRETS_WORDS.task);
    await vi.waitFor(() => expect(settled.get(req3.request)).toBe("completed"));
  });

  it("handles pre-launch cancellation via secrets cancel, load cancel, taskClosed, and OS notStarted refusal", async () => {
    const { line } = makeLoadLine();
    const ownerDir = scratchDir("secrets-cancel-load-");
    const custody = disposableCustody();
    const { dir } = makeProject("#!/bin/sh\nexit 0\n");
    const settled = new Map<string, string>();
    const settings = new SecretsSettings({
      open: async (initialize) => {
        const opened = await ProtectedSecrets.open({
          dir: ownerDir,
          custody,
          authentication: presentPerson,
          environment,
          initialize,
          load: line,
        });
        if (initialize) {
          await opened.putSecret("staging-token", "Staging token", Buffer.from(TOKEN), {
            discoverable: true,
          });
        }
        return opened;
      },
      raise: () => {},
      withdraw: () => {},
      settled: (_task, receipt) => {
        settled.set(receipt.request, receipt.state);
      },
      changed: () => {},
    });
    const opened = await settings.ready(true);
    if (!opened) throw new Error("expected opened owner");
    const cmd = settings.commandFor({ task: "task-cancel" });
    const openSpy = vi.spyOn(SecretVault.prototype, "open");

    const blocker = await line.reserveHost("blocker-cancel", {
      cpu: 4,
      memoryBytes: 4 * 1024 ** 3,
    });
    expect(blocker.admitted).toBe(true);

    const queueOne = async (id: string) => {
      const req = await cmd.inject({
        id,
        reason: "Cancel test",
        env: { TOKEN: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 2, memoryBytes: 512 * 1024 ** 2 },
      });
      await approveLocally(opened.protected, opened.requests, req.request, "started");
      await vi.waitFor(() =>
        expect(
          line.snapshot().runs.some((r) => r.taskId === "task-cancel" && r.state === "waiting"),
        ).toBe(true),
      );
      return req;
    };

    // 1. secrets cancel while queued
    const r1 = await queueOne("cancel-secrets");
    const c1 = await cmd.cancel(r1.request);
    expect(c1?.state).toBe("cancelled");
    expect(line.snapshot().runs.filter((r) => r.taskId === "task-cancel")).toHaveLength(0);

    // 2. load cancel while queued
    const r2 = await queueOne("cancel-load");
    const holdId = line.snapshot().runs.find((r) => r.taskId === "task-cancel")?.id;
    if (!holdId) throw new Error("expected queued hold");
    const cancelledHold = await line.forTask("task-cancel").cancel(holdId);
    expect(cancelledHold?.state).toBe("waiting");
    await vi.waitFor(() => expect(settled.get(r2.request)).toBe("cancelled"));

    // 3. taskClosed while queued
    const r3 = await queueOne("cancel-task-close");
    await settings.taskClosed("task-cancel");
    await vi.waitFor(() => expect(settled.get(r3.request)).toBe("cancelled"));

    // Zero vault.open calls across all 3 pre-launch cancellations!
    expect(openSpy).not.toHaveBeenCalled();

    if (blocker.admitted) blocker.admission.release("done", "left");

    // 4. OS notStarted refusal (ENOEXEC on a non-shebang file run directly) releases LoadLine cleanly
    const badBin = join(dir, "scripts", "not-exec");
    writeFileSync(badBin, "plain text without shebang\n");
    chmodSync(badBin, 0o755);
    const r4 = await cmd.inject({
      id: "not-started-enoexec",
      reason: "ENOEXEC test",
      env: { TOKEN: "staging-token" },
      argv: [badBin],
      cwd: dir,
      demand: { cpu: 1, memoryBytes: 128 * 1024 ** 2 },
    });
    await approveLocally(opened.protected, opened.requests, r4.request, "ended");
    expect(opened.requests.status(r4.request)?.state).toBe("unavailable");
    expect(opened.requests.status(r4.request)?.failure).toEqual({
      reason: "not-started",
      code: "ENOEXEC",
    });
    expect(line.snapshot().runs).toHaveLength(0);
  });

  it("accounts for POSIX process group until exit, preserves recipient env isolation, and handles post-launch cancel honestly", async () => {
    const { line } = makeLoadLine();
    const { backend, requests } = await makeOwner(line);
    const markerDir = realpathSync(scratchDir("secrets-pgid-"));
    const readyFile = join(markerDir, "ready");
    const envFile = join(markerDir, "env-names");
    const pgidFile = join(markerDir, "pgid");
    const goFile = join(markerDir, "go");

    // Script writes its own PID/PGID and env names, signals ready, then waits for goFile.
    const { dir } = makeProject(
      `#!/bin/sh
env | sed 's/=.*//' | sort > "${envFile}"
printf '%s:%s' "$$" "$(ps -o pgid= -p $$ | tr -d ' ')" > "${pgidFile}"
touch "${readyFile}"
while [ ! -f "${goFile}" ]; do sleep 0.05; done
exit 0
`,
    );

    const req = await requests.inject(
      {
        id: "pgid-isolation-1",
        reason: "Verify pgid and env isolation",
        env: { STAGING_SECRET: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir,
        demand: { cpu: 1, memoryBytes: 256 * 1024 ** 2 },
      },
      { task: "task-pgid" },
    );

    const runPromise = approveLocally(backend, requests, req.request, "ended");
    try {
      await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), { timeout: 10_000 });

      // Running in LoadLine and tracked in processRoots!
      await vi.waitFor(() =>
        expect(
          line.snapshot().runs.some((r) => r.taskId === "task-pgid" && r.state === "running"),
        ).toBe(true),
      );
      const [pidStr, pgidStr] = readFileSync(pgidFile, "utf8").split(":");
      const pid = Number(pidStr);
      const pgid = Number(pgidStr);
      expect(pid).toBeGreaterThan(0);
      expect(pgid).toBe(pid);
      expect(processRoots.readGroups().has(pid)).toBe(true);

      // Recipient environment contains ONLY stripped recipientBase + approved secret.
      const envNames = readFileSync(envFile, "utf8").trim().split("\n");
      expect(envNames).toContain("STAGING_SECRET");
      expect(envNames.some((n) => n.startsWith("INFINITARY_"))).toBe(false);
      expect(envNames).not.toContain("AWS_SECRET_ACCESS_KEY");

      // Post-launch secrets cancel never reports cancelled.
      expect(requests.canCancel(req.request)).toBe(false);
      const postCancel = await requests.cancel(req.request);
      expect(postCancel?.state).toBe("executing");
    } finally {
      // Always let child exit cleanly so no process is left behind.
      writeFileSync(goFile, "go");
    }

    // Verify clean completion + LoadLine release.
    const completed = await runPromise;
    expect(completed?.state).toBe("completed");
    expect(completed?.exitCode).toBe(0);
    await vi.waitFor(() => expect(line.snapshot().runs).toHaveLength(0), { timeout: 10_000 });

    // Verify load cancel after launch kills the process group and settles "unknown".
    const readyFile2 = join(markerDir, "ready2");
    const { dir: dir2 } = makeProject(
      `#!/bin/sh
touch "${readyFile2}"
sleep 30
`,
    );
    const req2 = await requests.inject(
      {
        id: "pgid-load-cancel",
        reason: "Verify load cancel after launch",
        env: { STAGING_SECRET: "staging-token" },
        argv: ["/bin/sh", "scripts/run.sh"],
        cwd: dir2,
        demand: { cpu: 1, memoryBytes: 256 * 1024 ** 2 },
      },
      { task: "task-kill" },
    );
    const runPromise2 = approveLocally(backend, requests, req2.request, "ended");
    await vi.waitFor(() => expect(existsSync(readyFile2)).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() =>
      expect(
        line.snapshot().runs.some((r) => r.taskId === "task-kill" && r.state === "running"),
      ).toBe(true),
    );
    const runningHold = line.snapshot().runs.find((r) => r.taskId === "task-kill");
    if (!runningHold) throw new Error("expected running hold");
    await line.forTask("task-kill").cancel(runningHold.id);
    const killed = await runPromise2;
    expect(killed?.state).toBe("unknown");
    expect(killed?.state).not.toBe("cancelled");
  });
});
