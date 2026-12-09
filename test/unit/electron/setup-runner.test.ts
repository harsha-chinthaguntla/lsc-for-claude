import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import {
  actFromPointer,
  checkAfterAct,
  MAX_RESULT_CHARS,
  parseQuestions,
  relativeTo,
  RUNNER_GUIDE,
  runSetupAct,
  trimHistory,
  TRIMMED_RESULT,
  type SetupAnswers,
  type SetupQuestion,
  type SetupRunEvent,
  type SetupRunnerDeps,
  type SkillVersion,
} from "../../../src-electron/engine/setup-runner.js";
import { createSetupRunStore, SetupRunBusyError, type SetupRunStore } from "../../../src-electron/engine/setup-run-store.js";
import type { UsageRow } from "../../../src-electron/engine/usage-store.js";
import type { ContentBlock, LLMProvider, LLMProviderConfig, Message, SystemPrompt } from "../../../src-electron/llm/provider.js";

type Call = [name: string, input: Record<string, unknown>];
type Step = Call[] | string | Error | ((messages: Message[]) => Call[] | string);

let seq = 0;
function fakeLlm(script: Step[]) {
  const seen: Array<{ system: SystemPrompt; messages: Message[]; config?: LLMProviderConfig }> = [];
  const llm: LLMProvider = {
    id: "fake",
    name: "fake",
    validateCredentials: async () => true,
    async chat(system, messages, _tools, config) {
      seen.push({ system, messages: structuredClone(messages), config });
      const raw = script.shift();
      if (raw === undefined) throw new Error("script exhausted");
      const step = typeof raw === "function" ? raw(messages) : raw;
      if (step instanceof Error) throw step;
      const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 };
      if (typeof step === "string") return { role: "assistant", content: [{ type: "text", text: step }], usage };
      return { role: "assistant", content: step.map(([name, input]) => ({ type: "tool_use", id: `t${++seq}`, name, input })), usage };
    },
  };
  return { llm, seen };
}

/** The tool results the model got back in the request after `round` (0-based). */
const resultsAfter = (seen: ReturnType<typeof fakeLlm>["seen"], round: number): ContentBlock[] => {
  const last = seen[round + 1].messages.at(-1)!;
  return typeof last.content === "string" ? [] : last.content.filter((b) => b.type === "tool_result");
};

const manifest = (pointer = "1.in") => JSON.stringify({ runId: "x", resumePointer: pointer, acts: [] });
const finishFiles = (run: string, pointer?: string): Call[] => [
  ["write_file", { path: `runs/${run}/run-manifest.json`, content: manifest(pointer) }],
  ["write_file", { path: `runs/${run}/run-learnings.jsonl`, content: '{"step":"0.1"}\n', mode: "append" }],
];

let tmp: string;
let skillDir: string;
let workDir: string;
let configFile: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "setup-runner-")));
  skillDir = path.join(tmp, "skill");
  workDir = path.join(tmp, "work");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Configure\nRun the Acts in order.");
  fs.writeFileSync(path.join(skillDir, "references", "how.md"), "# How to run\nAsk once.");
  fs.writeFileSync(path.join(skillDir, "references", "act-00.md"), "# Act 0\nStep 0.1 start a run.");
  fs.writeFileSync(path.join(skillDir, "references", "act-01.md"), "# Act 1\nStep 1.1 check licences.");
  configFile = path.join(tmp, "runner.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      preload: ["SKILL.md", "references/how.md"],
      acts: { "0": "references/act-00.md", "1": "references/act-01.md" },
      afterAct: ["run-manifest.json", "run-learnings.jsonl"],
      resume: { file: "run-manifest.json", key: "resumePointer" },
    })
  );
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("setup runner helpers", () => {
  it("reads the Act from the skill's resume point", () => {
    expect(actFromPointer("1.in")).toBe("1");
    expect(actFromPointer("10.3")).toBe("10");
    expect(actFromPointer("07")).toBe("7");
    expect(actFromPointer(4)).toBe("4");
    expect(actFromPointer("done")).toBeNull();
    expect(actFromPointer(null)).toBeNull();
  });

  it("takes absolute paths inside the folder as relative ones", () => {
    expect(relativeTo(tmp, path.join(tmp, "runs", "run-01", "a.json"))).toBe(path.join("runs", "run-01", "a.json"));
    expect(relativeTo(tmp, "runs/x")).toBe("runs/x");
    expect(relativeTo(tmp, "/etc/hosts")).toBe("/etc/hosts");
    expect(relativeTo(tmp, `${tmp}-other/x`)).toBe(`${tmp}-other/x`);
  });

  it("checks the questions the model sends", () => {
    expect(parseQuestions([{ key: "PFX", question: "Prefix?", recommended: "AB", options: ["AB", 3] }])).toEqual([{ key: "PFX", question: "Prefix?", recommended: "AB", options: ["AB"] }]);
    expect(() => parseQuestions([])).toThrow(/at least one/);
    expect(() => parseQuestions([{ key: "PFX" }])).toThrow(/Question 1 needs/);
  });

  it("checks the end-of-Act files, with {act} filled in", () => {
    const run = path.join(tmp, "run");
    fs.mkdirSync(run);
    const config = { preload: [], acts: {}, afterAct: ["m.json", "log.jsonl", "acts/act-{act}.md"] };
    expect(checkAfterAct(config, run, "3")).toEqual(["m.json is missing", "log.jsonl is missing", "acts/act-3.md is missing"]);
    fs.writeFileSync(path.join(run, "m.json"), "{");
    fs.writeFileSync(path.join(run, "log.jsonl"), '{"a":1}\n\nnot json\n');
    fs.mkdirSync(path.join(run, "acts"));
    fs.writeFileSync(path.join(run, "acts", "act-3.md"), "ok");
    const problems = checkAfterAct(config, run, "3");
    expect(problems[0]).toMatch(/^m\.json isn't valid JSON/);
    expect(problems[1]).toBe("log.jsonl line 3 isn't valid JSON");
    expect(problems).toHaveLength(2);
  });

  it("trims old tool results and long tool inputs, keeping the first and recent messages", () => {
    const big = "r".repeat(5_000);
    const messages: Message[] = [{ role: "user", content: big }];
    for (let i = 0; i < 10; i++) {
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: `u${i}`, name: "write_file", input: { path: "p", content: big } }] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `u${i}`, content: big }] });
    }
    expect(trimHistory(messages, 1_000_000)).toBe(0);
    expect(trimHistory(messages, 1_000, 4)).toBe(16);
    expect(messages[0].content).toBe(big);
    const old = messages[1].content as ContentBlock[];
    expect(old[0].input).toEqual({ path: "p", content: "[5000 characters, removed to save room]" });
    expect((messages[2].content as ContentBlock[])[0]).toMatchObject({ type: "tool_result", tool_use_id: "u0", content: TRIMMED_RESULT });
    expect((messages.at(-1)!.content as ContentBlock[])[0].content).toBe(big);
    expect((messages.at(-4)!.content as ContentBlock[])[0].input).toEqual({ path: "p", content: big });
  });
});

// The Release workflow installs with --ignore-scripts, so better-sqlite3 has no native build there; it
// sets LSC_NO_NATIVE_SQLITE. Anywhere else a missing native build fails this test.
describe.skipIf(process.env.LSC_NO_NATIVE_SQLITE === "1")("setup runner", () => {
  const ORG = "Admin@Example.com";
  let store: SetupRunStore;
  let events: SetupRunEvent[];
  let usage: UsageRow[];
  let studioCalls: Array<{ tool: string; args: Record<string, unknown> }>;
  let version: SkillVersion;
  beforeEach(() => {
    store = createSetupRunStore(new Database(":memory:"));
    events = [];
    usage = [];
    studioCalls = [];
    version = { commit: "aaa111", dirty: false };
  });

  const deps = (llm: LLMProvider, over: Partial<SetupRunnerDeps> = {}): SetupRunnerDeps => ({
    llm,
    model: "test-model",
    store,
    org: { username: ORG, alias: "ref", instanceUrl: "https://example.my.salesforce.com" },
    studio: async (tool, args) => {
      studioCalls.push({ tool, args });
      if (tool === "studio_api_version") return { version: "67.0", pinned: null, orgDefault: "67.0", available: ["67.0", "66.0"] };
      return { ok: true, version: "67.0", path: args.path, bytes: 20, data: { totalSize: 1, records: [{ Id: "001" }] } };
    },
    ask: async () => ({}),
    onEvent: (e) => events.push(e),
    recordUsage: (row) => usage.push(row),
    skillVersion: async () => version,
    now: () => new Date("2026-12-09T10:00:00Z"),
    ...over,
  });

  const start = (llm: LLMProvider, over: Partial<SetupRunnerDeps> = {}, req: Record<string, unknown> = {}) =>
    runSetupAct(deps(llm, over), { workDir, skillDir, configFile, ...req });

  it("starts a new run in the next run folder and runs Act 0 with the skill preloaded", async () => {
    fs.mkdirSync(path.join(workDir, "runs", "run-01"), { recursive: true });
    const inputs = path.join(tmp, "answers.json");
    fs.writeFileSync(inputs, '{"PFX":"AB"}\n');
    const { llm, seen } = fakeLlm([
      [
        ["copy_file", { from: "runs/inputs/run-inputs.json", to: "runs/run-02/run-inputs.frozen.json" }],
        ["api_versions", {}],
        ["org_read", { path: "query", params: { q: "SELECT Id FROM Organization" }, save_as: "artifacts/organization.json" }],
        ...finishFiles("run-02"),
      ],
      [["finish_act", { outcome: "completed", summary: "Act 0 done." }]],
    ]);
    const result = await start(llm, {}, { inputsFile: inputs });

    expect(result).toMatchObject({ act: "0", outcome: "completed", summary: "Act 0 done.", rounds: 2 });
    expect(result.run).toMatchObject({ org: "admin@example.com", status: "stopped", act: "0", error: null, skillCommit: "aaa111", skillDirty: false, skillDir });
    expect(result.run.runDir).toBe(path.join(workDir, "runs", "run-02"));
    expect(fs.readFileSync(path.join(workDir, "runs", "run-02", "run-inputs.frozen.json"), "utf-8")).toBe('{"PFX":"AB"}\n');
    expect(JSON.parse(fs.readFileSync(path.join(workDir, "runs", "run-02", "artifacts", "organization.json"), "utf-8"))).toEqual({ totalSize: 1, records: [{ Id: "001" }] });
    expect(studioCalls).toEqual([
      { tool: "studio_api_version", args: {} },
      { tool: "studio_org_read", args: { path: "query", params: { q: "SELECT Id FROM Organization" } } },
    ]);

    const system = seen[0].system as string[];
    expect(system).toHaveLength(3);
    expect(system[0]).toBe(RUNNER_GUIDE);
    expect(system[1]).toContain('<skill-file path="SKILL.md">\n# Configure');
    expect(system[1]).toContain('<skill-file path="references/how.md">');
    expect(system[2]).toContain('<skill-file path="references/act-00.md">');
    const first = seen[0].messages[0].content as string;
    expect(first).toContain(`Work folder (WORK_DIR): ${workDir}`);
    expect(first).toContain("This run's folder is runs/run-02/");
    expect(first).toContain("don't ask whether to resume");
    expect(first).toContain("Earlier run folders: run-01.");
    expect(first).toContain("Pre-filled answers are in runs/inputs/run-inputs.json.");
    expect(first).toContain("username Admin@Example.com");
    expect(seen[0].config).toMatchObject({ model: "test-model", maxTokens: 32_000 });
    expect(seen[0].config?.signal).toBeInstanceOf(AbortSignal);
    expect(resultsAfter(seen, 0).every((r) => !r.is_error)).toBe(true);

    expect(usage.map((u) => [u.conversationId, u.round])).toEqual([
      [`setup:${result.run.id}`, 0],
      [`setup:${result.run.id}`, 1],
    ]);
    expect(events.filter((e) => e.type === "status").map((e) => (e as { status: string }).status)).toEqual(["running", "stopped"]);
  });

  it("refuses finish_act until the end-of-Act files are there and readable", async () => {
    const { llm, seen } = fakeLlm([
      [["finish_act", { outcome: "completed", summary: "done" }]],
      [
        ["write_file", { path: "runs/run-01/run-manifest.json", content: "{" }],
        ["write_file", { path: "runs/run-01/run-learnings.jsonl", content: '{"step":"0.1"}\n', mode: "append" }],
        ["write_file", { path: "runs/run-01/run-manifest.json", content: '{"x":1}', mode: "append" }],
        ["finish_act", { outcome: "completed", summary: "done" }],
      ],
      // A manifest broken outside write_file (a hand edit, a crash) is still caught at finish_act.
      () => {
        fs.writeFileSync(path.join(workDir, "runs", "run-01", "run-manifest.json"), "{");
        return [["finish_act", { outcome: "completed", summary: "done" }]];
      },
      [...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "done" }]],
    ]);
    const result = await start(llm);
    expect(result.outcome).toBe("completed");
    const [missing] = resultsAfter(seen, 0);
    expect(missing).toMatchObject({ is_error: true });
    expect(missing.content).toContain("run-manifest.json is missing");
    expect(missing.content).toContain("run-learnings.jsonl is missing");
    const [broken, , appended, stillMissing] = resultsAfter(seen, 1);
    expect(broken).toMatchObject({ is_error: true });
    expect(broken.content).toMatch(/run-manifest\.json isn't valid JSON .*Nothing was written/);
    expect(appended).toMatchObject({ is_error: true });
    expect(appended.content).toMatch(/Write the whole file/);
    expect(stillMissing.content).toContain("run-manifest.json is missing");
    expect(resultsAfter(seen, 2)[0].content).toMatch(/run-manifest\.json isn't valid JSON/);
  });

  it("saves a big org answer in the run folder and shows the model only its start", async () => {
    const big = { records: [{ Description: "d".repeat(MAX_RESULT_CHARS) }] };
    const { llm, seen } = fakeLlm([
      [
        ["org_read", { path: "tooling/query", params: { q: "SELECT Id FROM ApexClass" } }],
        ["org_read", { path: "sobjects/Nope/describe" }],
      ],
      [...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "ok" }]],
    ]);
    const studio: SetupRunnerDeps["studio"] = async (_tool, args) =>
      args.path === "tooling/query" ? { ok: true, version: "67.0", path: args.path, bytes: 50_000, data: big } : { ok: false, version: "67.0", path: args.path, error: "NOT_FOUND: The requested resource does not exist" };
    await start(llm, { studio });
    const [cut, refused] = resultsAfter(seen, 0);
    expect(cut.is_error).toBe(false);
    expect((cut.content as string).length).toBeLessThan(5_000);
    expect(cut.content).toContain("runs/run-01/artifacts/org-reads/001.json");
    const saved = JSON.parse(fs.readFileSync(path.join(workDir, "runs", "run-01", "artifacts", "org-reads", "001.json"), "utf-8"));
    expect(saved).toEqual(big);
    // A Salesforce error is an answer to record, not a tool failure.
    expect(refused.is_error).toBe(false);
    expect(JSON.parse(refused.content as string)).toMatchObject({ ok: false, error: expect.stringContaining("NOT_FOUND") });
  });

  it("keeps the model's files inside this run's folder", async () => {
    fs.mkdirSync(path.join(workDir, "runs", "run-01"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "elsewhere"));
    const { llm, seen } = fakeLlm([
      (messages) => {
        fs.symlinkSync(path.join(tmp, "elsewhere"), path.join(workDir, "runs", "run-02", "out"));
        void messages;
        return [
          ["write_file", { path: "../escape.txt", content: "x" }],
          ["write_file", { path: "runs/run-01/other.json", content: "{}" }],
          ["write_file", { path: "runs/run-02/out/x.txt", content: "x" }],
          ["write_file", { path: path.join(workDir, "runs", "run-02", "abs.json"), content: "{}" }],
          ["write_file", { path: "runs/run-02/token.txt", content: `Bearer ${"z".repeat(40)}` }],
          ["read_skill_file", { path: "../work/runs" }],
          ["read_skill_file", { path: path.join(skillDir, "SKILL.md") }],
          ["read_file", { path: "runs/run-02/abs.json" }],
          ["list_files", { path: "runs" }],
          ["copy_file", { from: "../runner.json", to: "runs/run-02/c.json" }],
          ["no_such_tool", {}],
        ];
      },
      [...finishFiles("run-02"), ["finish_act", { outcome: "completed", summary: "ok" }]],
    ]);
    await start(llm);
    const r = resultsAfter(seen, 0);
    expect(r[0]).toMatchObject({ is_error: true, content: expect.stringMatching(/outside/) });
    expect(r[1]).toMatchObject({ is_error: true, content: "You can write only inside runs/run-02/" });
    expect(r[2]).toMatchObject({ is_error: true, content: expect.stringMatching(/outside/) });
    expect(r[3]).toMatchObject({ is_error: false });
    expect(r[4]).toMatchObject({ is_error: true, content: expect.stringMatching(/login token/) });
    expect(r[5]).toMatchObject({ is_error: true, content: expect.stringMatching(/outside/) });
    expect(r[6]).toMatchObject({ is_error: false, content: "# Configure\nRun the Acts in order." });
    expect(r[7]).toMatchObject({ is_error: false, content: "{}" });
    expect(r[8].content).toBe("run-01/\nrun-02/");
    expect(r[9]).toMatchObject({ is_error: true, content: expect.stringMatching(/outside/) });
    expect(r[10]).toMatchObject({ is_error: true, content: "Unknown tool no_such_tool" });
    expect(fs.existsSync(path.join(tmp, "escape.txt"))).toBe(false);
    expect(fs.readdirSync(path.join(tmp, "elsewhere"))).toEqual([]);
    expect(fs.existsSync(path.join(workDir, "runs", "run-01", "other.json"))).toBe(false);
  });

  it("asks the admin, with the run marked waiting meanwhile", async () => {
    let statusWhileAsking: string | undefined;
    let asked: SetupQuestion[] = [];
    const ask = async (questions: SetupQuestion[]): Promise<SetupAnswers> => {
      asked = questions;
      statusWhileAsking = store.live(ORG)?.status;
      return { PFX: "AB", EXTRA: "ignored" };
    };
    const { llm, seen } = fakeLlm([
      [["ask", { questions: [{ key: "PFX", question: "Which prefix?", recommended: "AB", why: "org name" }, { key: "CORP_CCY", question: "Corporate currency?" }] }]],
      [...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "ok" }]],
    ]);
    const result = await start(llm, { ask });
    expect(statusWhileAsking).toBe("waiting");
    expect(asked.map((q) => q.key)).toEqual(["PFX", "CORP_CCY"]);
    expect(JSON.parse(resultsAfter(seen, 0)[0].content as string)).toEqual({
      answers: { PFX: "AB", CORP_CCY: null },
      askedAt: "2026-12-09T10:00:00.000Z",
      answeredAt: "2026-12-09T10:00:00.000Z",
      waitedMinutes: 0,
    });
    expect(events.filter((e) => e.type === "status").map((e) => (e as { status: string }).status)).toEqual(["running", "waiting", "running", "stopped"]);
    expect(result.run.status).toBe("stopped");
  });

  it("runs reads side by side and keeps their results in order", async () => {
    let inFlight = 0;
    let most = 0;
    const studio: SetupRunnerDeps["studio"] = async (_tool, args) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, args.path === "a" ? 15 : 1));
      inFlight--;
      return { ok: true, path: args.path, data: args.path };
    };
    const { llm, seen } = fakeLlm([
      [
        ["org_read", { path: "a" }],
        ["org_read", { path: "b" }],
        ["now", {}],
        ["org_read", { path: "c" }],
      ],
      [...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "ok" }]],
    ]);
    await start(llm, { studio });
    expect(most).toBe(3);
    const r = resultsAfter(seen, 0);
    expect(r.map((x) => JSON.parse(x.content as string).path ?? "now")).toEqual(["a", "b", "now", "c"]);
    expect(JSON.parse(r[2].content as string)).toEqual({ utc: "2026-12-09T10:00:00.000Z" });
  });

  it("doesn't run calls the model made after finish_act", async () => {
    const { llm, seen } = fakeLlm([[...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "ok" }], ["write_file", { path: "runs/run-01/late.txt", content: "x" }]]]);
    const result = await start(llm);
    expect(result.outcome).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(fs.existsSync(path.join(workDir, "runs", "run-01", "late.txt"))).toBe(false);
  });

  it("marks the run done, stopped with the reason, or failed, by the outcome", async () => {
    const done = await start(fakeLlm([[...finishFiles("run-01"), ["finish_act", { outcome: "completed", summary: "All Acts done.", run_complete: true }]]]).llm);
    expect(done.run).toMatchObject({ status: "done", error: null });
    const blocked = await start(fakeLlm([[...finishFiles("run-02"), ["finish_act", { outcome: "blocked", summary: "Step 1.3 needs a licence." }]]]).llm);
    expect(blocked).toMatchObject({ outcome: "blocked", run: { status: "stopped", error: "Step 1.3 needs a licence." } });
    const failed = await start(fakeLlm([[...finishFiles("run-03"), ["finish_act", { outcome: "failed", summary: "Inputs are invalid." }]]]).llm);
    expect(failed).toMatchObject({ outcome: "failed", run: { status: "failed", error: "Inputs are invalid." } });
    const bad = fakeLlm([[["finish_act", { outcome: "maybe", summary: "x" }]], [["finish_act", { outcome: "completed", summary: " " }]], "giving up", "still", "no"]);
    const r = await start(bad.llm);
    expect(resultsAfter(bad.seen, 0)[0]).toMatchObject({ is_error: true, content: "outcome is completed, blocked or failed" });
    expect(resultsAfter(bad.seen, 1)[0]).toMatchObject({ is_error: true, content: "Give a short summary for the admin" });
    expect(r.outcome).toBe("stopped");
  });

  it("nudges a model that stops talking, then stops the run", async () => {
    const { llm, seen } = fakeLlm(["Done reading.", "Ok.", "Bye."]);
    const result = await start(llm);
    expect(result).toMatchObject({ outcome: "stopped", rounds: 3, run: { status: "stopped", error: "The model stopped without finishing Act 0; resume the run to try again." } });
    expect(seen[1].messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("call finish_act") });
  });

  it("pauses after the request limit", async () => {
    const read: Call[] = [["now", {}]];
    const result = await start(fakeLlm([read, read, read]).llm, { maxRounds: 2 });
    expect(result).toMatchObject({ outcome: "stopped", rounds: 2, run: { status: "stopped", error: "Paused after 2 requests; resume the run to carry on with Act 0." } });
  });

  it("stops when aborted while waiting on the admin, and on a model error", async () => {
    const controller = new AbortController();
    const ask = () => new Promise<SetupAnswers>(() => controller.abort());
    const asking = await runSetupAct(deps(fakeLlm([[["ask", { questions: [{ key: "PFX", question: "?" }] }]]]).llm, { ask }), { workDir, skillDir, configFile, signal: controller.signal });
    expect(asking).toMatchObject({ outcome: "stopped", run: { status: "stopped", error: "Stopped before Act 0 finished." } });

    const broken = await start(fakeLlm([new Error("529 overloaded")]).llm);
    expect(broken).toMatchObject({ outcome: "stopped", rounds: 0, run: { status: "stopped", error: "529 overloaded" } });
  });

  it("refuses a new run while the org has a live one, before making a folder", async () => {
    store.create({ org: ORG, skillDir, skillCommit: null, skillDirty: false, runDir: "/elsewhere" });
    await expect(start(fakeLlm([]).llm)).rejects.toBeInstanceOf(SetupRunBusyError);
    expect(fs.existsSync(path.join(workDir, "runs"))).toBe(false);
  });

  it("resumes a stopped run at the skill's resume point and says when the skill changed", async () => {
    const first = await start(fakeLlm([[...finishFiles("run-01", "1.in"), ["finish_act", { outcome: "completed", summary: "Act 0 done." }]]]).llm);
    version = { commit: "bbb222", dirty: true };
    const { llm, seen } = fakeLlm([[...finishFiles("run-01", "2.in"), ["finish_act", { outcome: "completed", summary: "Act 1 done." }]]]);
    const again = await runSetupAct(deps(llm), { runId: first.run.id, configFile });
    expect(again).toMatchObject({ act: "1", outcome: "completed", run: { id: first.run.id, act: "1", skillCommit: "bbb222", skillDirty: true, status: "stopped" } });
    expect((seen[0].system as string[])[2]).toContain('<skill-file path="references/act-01.md">');
    const message = seen[0].messages[0].content as string;
    expect(message).toContain(`The run stopped at ${first.run.updatedAt}. Read its files and carry on`);
    expect(message).toContain("count the time from then until now as waiting on the admin");
    expect(message).toContain("The skill changed since this run last ran: commit aaa111 → bbb222.");
    expect(events.some((e) => e.type === "warning" && e.message.includes("bbb222"))).toBe(true);
    expect(store.list(ORG)).toHaveLength(1);
  });

  it("says so when Roz closed during the Act it resumes", async () => {
    const first = await start(fakeLlm([[...finishFiles("run-01", "1.in"), ["finish_act", { outcome: "completed", summary: "Act 0 done." }]]]).llm);
    store.update(first.run.id, { status: "running" });
    store.recoverInterrupted(new Date("2026-12-09T12:00:00Z"));
    const { llm, seen } = fakeLlm([[...finishFiles("run-01", "2.in"), ["finish_act", { outcome: "completed", summary: "Act 1 done." }]]]);
    await runSetupAct(deps(llm), { runId: first.run.id, configFile });
    const message = seen[0].messages[0].content as string;
    expect(message).toContain("Roz closed during the Act; the run was marked stopped at 2026-12-09T12:00:00.000Z, when Roz started again. Read its files");
    expect(message).not.toContain("The run stopped at");
  });

  it("refuses to resume a run that is live, finished, someone else's, or given new answers", async () => {
    const live = store.create({ org: ORG, skillDir, skillCommit: null, skillDirty: false, runDir: path.join(workDir, "runs", "run-01") });
    const { llm } = fakeLlm([]);
    await expect(runSetupAct(deps(llm), { runId: live.id, configFile })).rejects.toBeInstanceOf(SetupRunBusyError);
    store.update(live.id, { status: "done" });
    await expect(runSetupAct(deps(llm), { runId: live.id, configFile })).rejects.toThrow(/has finished/);
    store.update(live.id, { status: "stopped" });
    await expect(runSetupAct(deps(llm, { org: { username: "other@example.com" } }), { runId: live.id, configFile })).rejects.toThrow(/belongs to admin@example.com/);
    await expect(runSetupAct(deps(llm), { runId: live.id, configFile, inputsFile: configFile })).rejects.toThrow(/only when a run starts/);
    await expect(runSetupAct(deps(llm), { runId: live.id, configFile })).rejects.toThrow(/run folder .* is gone/);
    await expect(runSetupAct(deps(llm), { runId: "nope", configFile })).rejects.toThrow(/No guided setup run/);
  });

  it("refuses an Act the runner config doesn't name", async () => {
    await expect(start(fakeLlm([]).llm, {}, { act: "9" })).rejects.toThrow(/names no file for Act 9/);
    expect(fs.existsSync(path.join(workDir, "runs"))).toBe(false);
  });
});
