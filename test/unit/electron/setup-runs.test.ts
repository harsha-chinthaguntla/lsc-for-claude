import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { NO_SKILL, orgWorkDir, SetupRuns, setupSkillFrom, type SetupRunsDeps, type SetupRunsEvent, type SetupSkill } from "../../../src-electron/engine/setup-runs.js";
import { createSetupRunStore, SetupRunBusyError, type SetupRunStore } from "../../../src-electron/engine/setup-run-store.js";
import { INPUTS_FILE } from "../../../src-electron/engine/setup-run-files.js";
import type { SetupOrg } from "../../../src-electron/engine/setup-runner.js";
import type { UsageRow } from "../../../src-electron/engine/usage-store.js";
import type { ContentBlock, LLMProvider, Message } from "../../../src-electron/llm/provider.js";

type Call = [name: string, input: Record<string, unknown>];
/** What the fake model does next, from the conversation so far; runs at once share it. */
type Brain = (messages: Message[]) => Call[];

let seq = 0;
function fakeLlm(brain: () => Brain) {
  const llm: LLMProvider = {
    id: "fake",
    name: "fake",
    validateCredentials: async () => true,
    async chat(_system, messages) {
      const calls = brain()(messages);
      const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 };
      return { role: "assistant", content: calls.map(([name, input]) => ({ type: "tool_use", id: `t${++seq}`, name, input })), usage };
    },
  };
  return llm;
}

const firstText = (messages: Message[]) => (typeof messages[0].content === "string" ? messages[0].content : "");
const aliasIn = (messages: Message[]) => /alias (\S+),/.exec(firstText(messages))?.[1] ?? "?";
const resumed = (messages: Message[]) => firstText(messages).includes("carry on from where they say");
/** The text of the last tool result the model got. */
const lastResult = (messages: Message[]) => {
  const last = messages.at(-1)!.content as ContentBlock[];
  return String(last.find((b) => b.type === "tool_result")?.content ?? "");
};

const FINISH: Call = ["finish_act", { outcome: "completed", summary: "Done." }];
/** Reads the org once, naming the org the run was told it's on, then finishes. */
const readThenFinish: Brain = (m) => (m.length === 1 ? [["org_read", { path: "query", params: { q: `SELECT Id FROM Organization -- ${aliasIn(m)}` } }]] : [FINISH]);
/** Asks two questions, then finishes; a resumed run reads the org instead of asking. */
const askThenFinish: Brain = (m) => {
  if (m.length > 1) return [FINISH];
  if (resumed(m)) return readThenFinish(m);
  return [["ask", { questions: [{ key: "PFX", question: "Prefix?", recommended: "AB" }, { key: "NOTE", question: "Anything else?" }] }]];
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 3_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("setup runs helpers", () => {
  it("takes the skill folder from settings, else from the environment", () => {
    const env = { LSC_SETUP_SKILL_DIR: "/env/skill", LSC_SETUP_RUNNER_CONFIG: "/env/runner.json" };
    expect(setupSkillFrom({ dir: "/s", config: "/s.json" }, env)).toEqual({ dir: "/s", config: "/s.json" });
    expect(setupSkillFrom({ dir: "/s" }, env)).toEqual({ dir: "/s" });
    expect(setupSkillFrom(undefined, env)).toEqual({ dir: "/env/skill", config: "/env/runner.json" });
    expect(setupSkillFrom({ dir: "" }, { LSC_SETUP_SKILL_DIR: "/env/skill" })).toEqual({ dir: "/env/skill" });
    expect(setupSkillFrom(undefined, {})).toBeNull();
  });

  it("gives each org one work folder, named without its username", () => {
    const dir = orgWorkDir("/root", "Admin@Example.com");
    expect(dir).toBe(orgWorkDir("/root", "admin@example.com"));
    expect(path.dirname(dir)).toBe("/root");
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{12}$/);
    expect(orgWorkDir("/root", "other@example.com")).not.toBe(dir);
  });
});

// The Release workflow installs with --ignore-scripts, so better-sqlite3 has no native build there; it
// sets LSC_NO_NATIVE_SQLITE. Anywhere else a missing native build fails this test.
describe.skipIf(process.env.LSC_NO_NATIVE_SQLITE === "1")("setup runs", () => {
  const A: SetupOrg = { username: "Admin@A.example.com", alias: "a", instanceUrl: "https://a.my.salesforce.com" };
  const B: SetupOrg = { username: "admin@b.example.com", alias: "b", instanceUrl: "https://b.my.salesforce.com" };
  const keyA = "admin@a.example.com";

  let tmp: string;
  let skill: SetupSkill;
  let workRoot: string;
  let store: SetupRunStore;
  let events: Array<{ org: string; event: SetupRunsEvent }>;
  let usage: UsageRow[];
  let calls: Array<{ org: SetupOrg; tool: string; args: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal }>;
  let brain: Brain;
  /** Org reads wait for this when set. */
  let readGate: Promise<void> | null;
  let llm: LLMProvider;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "setup-runs-")));
    const dir = path.join(tmp, "skill");
    fs.mkdirSync(path.join(dir, "references"), { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "# Configure\nRun the Acts in order.");
    fs.writeFileSync(path.join(dir, "references", "act-00.md"), "# Act 0\nStep 0.1 start a run.");
    fs.writeFileSync(path.join(dir, "references", "act-01.md"), "# Act 1\nStep 1.1 check licences.");
    const config = path.join(tmp, "runner.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        preload: ["SKILL.md"],
        acts: { "0": "references/act-00.md", "1": "references/act-01.md" },
        orgInputs: { ORG_ALIAS: "alias", ORG_URL: "instanceUrl" },
      })
    );
    skill = { dir, config };
    workRoot = path.join(tmp, "work");
    store = createSetupRunStore(new Database(":memory:"));
    events = [];
    usage = [];
    calls = [];
    brain = readThenFinish;
    readGate = null;
    llm = fakeLlm(() => brain);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const make = (over: Partial<SetupRunsDeps> = {}) =>
    new SetupRuns({
      llm: () => llm,
      model: () => "test-model",
      call: async (org, tool, args, timeoutMs, signal) => {
        calls.push({ org, tool, args, timeoutMs, signal });
        if (tool === "studio_api_version") return { version: "67.0", pinned: null, orgDefault: "67.0", available: ["67.0"] };
        if (readGate) await readGate;
        return { ok: true, version: "67.0", path: args.path, bytes: 20, data: { totalSize: 1, records: [{ Id: "00D" }] } };
      },
      resolveOrg: async (username) => (username === keyA ? { ...A, alias: "a-renamed" } : null),
      store,
      workRoot,
      skill: () => skill,
      emit: (org, event) => events.push({ org, event }),
      recordUsage: (row) => usage.push(row),
      skillVersion: async () => ({ commit: "aaa111", dirty: false }),
      now: () => new Date("2026-12-10T10:00:00Z"),
      ...over,
    });

  const ended = (runId: string) => waitFor(() => events.find((e) => e.event.type === "ended" && e.event.runId === runId)?.event);
  const readsOf = (org: SetupOrg) => calls.filter((c) => c.tool === "studio_org_read" && c.org.username === org.username);

  it("refuses to start without a skill folder, its runner config or a model, leaving nothing behind", async () => {
    await expect(make({ skill: () => null }).start(A)).rejects.toThrow(NO_SKILL);
    await expect(make({ skill: () => ({ dir: path.join(tmp, "nope") }) }).start(A)).rejects.toThrow(/skill folder .*nope isn't there/);
    await expect(make({ skill: () => ({ dir: skill.dir, config: path.join(tmp, "nope.json") }) }).start(A)).rejects.toThrow(/runner config .*nope\.json isn't there/);
    await expect(make({ llm: () => null }).start(A)).rejects.toThrow(/isn't connected to a model/);
    const runs = make();
    await expect(runs.start(A, { act: "7" })).rejects.toThrow(/names no file for Act 7/);
    expect(runs.list(A.username)).toEqual([]);
    expect(runs.liveOrgs()).toEqual([]);
  });

  it("keeps each run on the org it started in, with two orgs running at once", async () => {
    const gate = deferred();
    readGate = gate.promise;
    const runs = make();
    const [a, b] = await Promise.all([runs.start(A), runs.start(B)]);
    await waitFor(() => readsOf(A).length === 1 && readsOf(B).length === 1);
    expect(runs.liveOrgs().sort()).toEqual([keyA, "admin@b.example.com"]);
    gate.resolve();
    expect(await ended(a.runId)).toMatchObject({ act: "0", outcome: "completed", summary: "Done.", rounds: 2 });
    await ended(b.runId);

    // Each org's reads were the ones its own run asked for, and every event names the run's org.
    expect(readsOf(A).map((c) => c.args.params)).toEqual([{ q: "SELECT Id FROM Organization -- a" }]);
    expect(readsOf(B).map((c) => c.args.params)).toEqual([{ q: "SELECT Id FROM Organization -- b" }]);
    expect(calls.every((c) => c.org === A || c.org === B)).toBe(true);
    for (const e of events) expect(e.org).toBe(e.event.runId === a.runId ? keyA : "admin@b.example.com");
    expect(runs.list(A.username).map((r) => r.id)).toEqual([a.runId]);
    expect(runs.get(a.runId)).toMatchObject({ org: keyA, status: "stopped", act: "0", skillCommit: "aaa111" });
    expect(runs.liveOrgs()).toEqual([]);

    // The org's own values went into its inputs file, in its own work folder.
    const inputs = (org: SetupOrg) => JSON.parse(fs.readFileSync(path.join(orgWorkDir(workRoot, org.username), INPUTS_FILE), "utf-8"));
    expect(inputs(A)).toEqual({ ORG_ALIAS: "a", ORG_URL: "https://a.my.salesforce.com" });
    expect(inputs(B)).toEqual({ ORG_ALIAS: "b", ORG_URL: "https://b.my.salesforce.com" });

    // Each request's usage is kept under its run.
    expect(usage).toHaveLength(4);
    expect(usage.filter((u) => u.conversationId === `setup:${a.runId}`)).toHaveLength(2);
    expect(usage.filter((u) => u.conversationId === `setup:${b.runId}`)).toHaveLength(2);
  });

  it("lets one run at a time start in an org", async () => {
    const gate = deferred();
    readGate = gate.promise;
    const runs = make();
    const [first, second] = await Promise.allSettled([runs.start(A), runs.start(A)]);
    expect(first.status).toBe("fulfilled");
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(SetupRunBusyError);
    const { runId } = (first as PromiseFulfilledResult<{ runId: string }>).value;
    const third = await runs.start(A).catch((e: unknown) => e);
    expect(third).toBeInstanceOf(SetupRunBusyError);
    expect((third as SetupRunBusyError).runId).toBe(runId);
    gate.resolve();
    await ended(runId);
    expect(runs.list(A.username)).toHaveLength(1);
  });

  it("holds a run's questions for the window and gives the run the answers", async () => {
    brain = askThenFinish;
    const runs = make();
    const { runId } = await runs.start(A);
    const ask = await waitFor(() => runs.pending()[0]);
    expect(ask).toEqual({
      askId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      runId,
      org: keyA,
      questions: [
        { key: "PFX", question: "Prefix?", recommended: "AB" },
        { key: "NOTE", question: "Anything else?" },
      ],
      askedAt: "2026-12-10T10:00:00.000Z",
    });
    expect(events).toContainEqual({ org: keyA, event: { type: "ask", runId, ask } });
    expect(runs.get(runId)!.status).toBe("waiting");

    expect(runs.answer(runId, ask.askId, { PFX: "AB", OTHER: "x" })).toEqual({ error: "Nothing asked OTHER." });
    expect(runs.answer(runId, ask.askId, { PFX: 3 })).toEqual({ error: "The answer to PFX must be text." });
    expect(runs.answer(runId, ask.askId, ["AB"])).toEqual({ error: "Answers must be given by question." });
    expect(runs.answer(randomUUID(), ask.askId, { PFX: "AB" })).toEqual({ error: "Those questions were already answered, or the run stopped." });
    expect(runs.pending()).toHaveLength(1);

    let seen: Message[] = [];
    brain = (m) => {
      if (!seen.length) seen = [...m]; // the runner keeps adding to the same list
      return askThenFinish(m);
    };
    expect(runs.answer(runId, ask.askId, { PFX: "  AB  ", NOTE: "   " })).toEqual({ ok: true });
    expect(runs.pending()).toEqual([]);
    expect(events).toContainEqual({ org: keyA, event: { type: "ask-closed", runId, askId: ask.askId } });
    expect(await ended(runId)).toMatchObject({ outcome: "completed" });
    expect(JSON.parse(lastResult(seen)).answers).toEqual({ PFX: "AB", NOTE: null });
    expect(runs.answer(runId, ask.askId, { PFX: "AB" })).toEqual({ error: "Those questions were already answered, or the run stopped." });
  });

  it("stops a run waiting on questions, saying so, and withdraws them", async () => {
    brain = askThenFinish;
    const runs = make();
    const { runId } = await runs.start(A);
    const ask = await waitFor(() => runs.pending()[0]);
    const t = Date.now();
    const run = await runs.stop(runId);
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(run).toMatchObject({ status: "stopped", error: "Stopped before Act 0 finished." });
    expect(runs.pending()).toEqual([]);
    expect(events).toContainEqual({ org: keyA, event: { type: "ask-closed", runId, askId: ask.askId } });
    expect(await ended(runId)).toMatchObject({ outcome: "stopped" });
    expect(runs.liveOrgs()).toEqual([]);
    expect(runs.answer(runId, ask.askId, { PFX: "AB" })).toEqual({ error: "Those questions were already answered, or the run stopped." });
    expect(await runs.stop(runId)).toMatchObject({ status: "stopped" });
  });

  it("stops a run in the middle of an org read and cancels the read", async () => {
    readGate = new Promise(() => {}); // the read never comes back on its own
    const runs = make();
    const { runId } = await runs.start(A);
    const read = await waitFor(() => readsOf(A)[0]);
    expect(read.timeoutMs).toBe(120_000);
    expect(read.signal?.aborted).toBe(false);
    const t = Date.now();
    expect(await runs.stop(runId)).toMatchObject({ status: "stopped", error: "Stopped before Act 0 finished." });
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(read.signal?.aborted).toBe(true);
  });

  it("stops every run for quitting", async () => {
    readGate = new Promise(() => {});
    const runs = make();
    const [a, b] = await Promise.all([runs.start(A), runs.start(B)]);
    await waitFor(() => readsOf(A).length && readsOf(B).length);
    await runs.stopAll();
    expect(runs.liveOrgs()).toEqual([]);
    expect(runs.get(a.runId)!.status).toBe("stopped");
    expect(runs.get(b.runId)!.status).toBe("stopped");
  });

  it("resumes a stopped run on its own org as that login is now", async () => {
    brain = askThenFinish;
    const runs = make();
    const { runId } = await runs.start(A);
    await waitFor(() => runs.pending()[0]);
    await expect(runs.resume(runId)).rejects.toBeInstanceOf(SetupRunBusyError);
    await runs.stop(runId);

    calls = [];
    expect(await runs.resume(runId)).toEqual({ runId });
    const endings = await waitFor(() => {
      const all = events.filter((e) => e.event.type === "ended" && e.event.runId === runId).map((e) => e.event);
      return all.length === 2 && all;
    });
    expect(endings.map((e) => e.type === "ended" && e.outcome)).toEqual(["stopped", "completed"]);
    // The run was resolved again by its username: the read went to that login, under its new alias.
    expect(readsOf(A).map((c) => [c.org.alias, c.args.params])).toEqual([["a-renamed", { q: "SELECT Id FROM Organization -- a-renamed" }]]);
    expect(runs.list(A.username)).toHaveLength(1);
  });

  it("won't resume a run whose login is gone, or on another skill folder", async () => {
    const runs = make();
    const { runId } = await runs.start(A);
    await ended(runId);
    await expect(make({ resolveOrg: async () => null }).resume(runId)).rejects.toThrow(`The login for ${keyA} is gone`);
    const other = path.join(tmp, "other-skill");
    fs.mkdirSync(other);
    await expect(make({ skill: () => ({ dir: other }) }).resume(runId)).rejects.toThrow(/This run uses the skill in .*skill; set that folder/);
    await expect(make({ skill: () => null }).resume(runId)).rejects.toThrow(/This run uses the skill in/);
    await expect(runs.resume(randomUUID())).rejects.toThrow("That guided setup run is gone.");
  });

  it("says so when a run that started ends with an error", async () => {
    const runId = randomUUID();
    const runs = make({
      runAct: async (deps) => {
        deps.onEvent?.({ type: "status", runId, status: "running", act: "0" });
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("The database connection is not open");
      },
    });
    expect(await runs.start(A)).toEqual({ runId });
    expect(await waitFor(() => events.find((e) => e.event.type === "warning")?.event)).toEqual({
      type: "warning",
      runId,
      message: "The run ended with an error: The database connection is not open",
    });
    expect(runs.liveOrgs()).toEqual([]);
  });
});
