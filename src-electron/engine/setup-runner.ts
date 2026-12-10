import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import type { ContentBlock, LLMProvider, Message, StreamChunk, ToolDefinition } from "../llm/provider.js";
import { usageRow, type UsageRow } from "./usage-store.js";
import {
  INTERRUPTED_RUN,
  SetupRunBusyError,
  type SetupRun,
  type SetupRunStatus,
  type SetupRunStore,
} from "./setup-run-store.js";
import {
  dataFileContent,
  findInFiles,
  listFolder,
  listRunFolders,
  fillOrgInputs,
  loadRunnerConfig,
  makeRunFolder,
  orgInputConflicts,
  orgInputValues,
  placeInputs,
  readLines,
  resolveInside,
  RUNS_DIR,
  writeInside,
  INPUTS_FILE,
  type RunnerConfig,
} from "./setup-run-files.js";

/**
 * Guided setup: Roz's model runs one Act of a setup skill (a folder of Markdown the admin points Roz
 * at) against the session's org, the way an agent with a shell would, but through Roz's own tools:
 * org reads go through the org's MCP server (`studio_org_read`), files stay in the run folder, and
 * questions go to the admin. This runner makes no changes to the org; a step that needs one ends the
 * Act as blocked.
 *
 * One call runs one Act and ends: when the model calls `finish_act`, when it stops or is stopped, or
 * after `maxRounds` requests. The run's state is the skill's own files in the run folder plus the
 * run row in the store, so a stopped run carries on from the skill's resume point.
 */

/** Calls a Studio tool on the run's org. The signal cancels a call still in flight when the run stops. */
export type StudioCall = (tool: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => Promise<unknown>;

export interface SetupOrg {
  /** The connection's username; runs are kept per username, lowercased. */
  username: string;
  alias?: string;
  instanceUrl?: string;
}

export interface SetupQuestion {
  /** The skill's name for the answer ("CORP_CCY"). */
  key: string;
  question: string;
  options?: string[];
  recommended?: string;
  /** Where the recommendation comes from. */
  why?: string;
}

/** Answers by key; null when the admin gave none. */
export type SetupAnswers = Record<string, string | null>;

export interface SkillVersion {
  commit: string | null;
  dirty: boolean;
}

export type SetupRunEvent =
  | { type: "status"; runId: string; status: SetupRunStatus; act: string; error?: string | null }
  | { type: "round"; runId: string; round: number }
  | { type: "text"; runId: string; text: string }
  | { type: "tool"; runId: string; name: string; detail: string; ok: boolean; ms: number }
  | { type: "warning"; runId: string; message: string };

export interface SetupRunnerDeps {
  llm: LLMProvider;
  model?: string;
  /** Calls a tool on the org's MCP server and returns its parsed JSON; throws on a tool error. */
  studio: StudioCall;
  store: SetupRunStore;
  org: SetupOrg;
  /** Puts questions to the admin; resolves with what they answered. */
  ask: (questions: SetupQuestion[], signal: AbortSignal) => Promise<SetupAnswers>;
  onEvent?: (event: SetupRunEvent) => void;
  recordUsage?: (row: UsageRow) => void;
  /** The skill folder's git commit and whether it has edits (default: asks git). */
  skillVersion?: (dir: string) => Promise<SkillVersion>;
  now?: () => Date;
  maxRounds?: number;
  cache?: boolean;
}

export interface SetupActRequest {
  /** Carry on with this run; without it a new run starts. */
  runId?: string;
  /** The Act to run; a new run starts at "0", a resumed one where the skill's resume point says. */
  act?: string;
  /** New runs: the folder that holds `runs/`. */
  workDir?: string;
  /** New runs: the skill folder. */
  skillDir?: string;
  /** The runner config, if it isn't `roz-runner.json` in the skill folder. */
  configFile?: string;
  /** New runs: answers the admin filled in before the run (JSON), put where the skill looks for them. */
  inputsFile?: string;
  signal?: AbortSignal;
}

export type SetupActOutcome = "completed" | "blocked" | "failed" | "stopped";

export interface SetupActResult {
  run: SetupRun;
  act: string;
  outcome: SetupActOutcome;
  /** The model's summary, or why the Act stopped. */
  summary: string;
  rounds: number;
}

export const MAX_SETUP_ROUNDS = 250;
const MAX_TOKENS = 32_000;
const MAX_NUDGES = 2;
/** Tool results above this many characters are saved to a file and shown cut. */
export const MAX_RESULT_CHARS = 40_000;
const PREVIEW_CHARS = 4_000;
const PARALLEL = 6;
const ORG_READ_TIMEOUT_MS = 120_000;

export const RUNNER_GUIDE = `You run one Act of a guided setup skill against a Salesforce org, for an admin, inside Roz (a desktop app). The skill's files follow this guide. Do what they say, with these differences for this app:

- You have no shell, no sf CLI and no browser. Use the tools: org_read for every org read (a REST GET), api_versions for the org's API versions (what GET /services/data/ answers), now for the time, read_skill_file and find_in_skill for the skill's files, list_files, read_file, write_file and copy_file for run files, ask for questions to the admin, finish_act at the end.
- Roz is already logged in to the org through the connection named in the first message. Never ask for a login, password, token or org URL, and never write a password or token to a file. Where the skill checks or makes a login, use that connection.
- When a step needs something you don't have here (a command, a browser, a Metadata API retrieve), use the step's own fallback. If it has none, record the step the way the skill says for a step that couldn't run, and go on only if the skill allows it; otherwise finish the Act as blocked.
- This runner can't change the org. If a step needs a change, don't try another way: finish the Act as blocked and name the step.
- Ask the admin only what the skill says to ask, with ask: each question keyed by the skill's input name, with your recommended answer and where it comes from. Don't ask whether to go on to the next Act; finish_act ends this one and the admin starts the next.
- A stop where the skill waits for the admin's choice (stop, or go on on their explicit answer) is a question too: ask it keyed STOP_<step> (e.g. STOP_0.9c), the skill's report in a few plain sentences as the question, its choices as options and the one it recommends as recommended. Go on only on an answer the skill lets you go on with, recorded where the skill says; otherwise, or with no answer, finish the Act as blocked. A stop that offers no choice ends the Act as blocked.
- Skill paths are relative to the skill folder. Run paths are relative to the work folder (WORK_DIR), like runs/run-01/run-manifest.json; you can write only inside this run's folder.
- Save org answers the skill keeps with org_read's save_as rather than copying them into files yourself.
- A step is done only when its check passes (its postcondition, pass or verify column). Before you record a step as done, hold that check against what you read and wrote, and fix what falls short.
- In the run's data files (JSON, YAML), every key a check or the skill's schema names gets an entry of its own, under its own name, with its plain value or PENDING. The value is the one the skill's rules give it: the admin's answer as they gave it, or what the skill says to take from the org (then it isn't PENDING). A catch-all entry for the rest doesn't pass, and your own notes or judgements ("already done", "not needed") never go inside or replace a value: put them in the summary or the learnings log.
- Before finish_act, bring the run's files up to date the way the skill says for the end of an Act (status, summary, resume point, timings).
- Work through the steps with tools. Keep any text short; don't describe what you're about to do.`;

export const SETUP_TOOLS: ToolDefinition[] = [
  {
    name: "org_read",
    description:
      'One REST GET from the org as Roz\'s connection, at the org\'s API version. `path` is relative to /services/data/vNN.0/ ("query", "tooling/query", "sobjects/Account/describe", "headless/metadata?type=QuoteSettings&fullName=Quote", "setup/org/preferences/<Name>"), or a full /services/data/vNN.0/ path such as a nextRecordsUrl. Put SOQL in params: { q: "SELECT …" }. Reads only query, queryAll, sobjects, tooling/query, tooling/sobjects, headless/metadata, metadata/deployRequest, setup/org, connect, ui-api and tabs. The answer is { ok: true, version, path, bytes, data } or { ok: false, error }: a Salesforce error (an object, field or setting this org doesn\'t have) is an ok: false answer to record, not a tool failure. With save_as the response is also saved in this run\'s folder. Big answers are saved for you and shown cut.',
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        params: { type: "object", additionalProperties: { type: "string" }, description: "Query string values, encoded for you." },
        save_as: { type: "string", description: "Optional: where to save the response (data, or the error) in this run's folder, e.g. artifacts/organization.json." },
      },
      required: ["path"],
    },
  },
  {
    name: "api_versions",
    description: "The org's API versions (what GET /services/data/ lists): { version (the one Roz uses), orgDefault, pinned, available (newest first) }.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "now",
    description: "The current time (UTC, ISO 8601).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "read_skill_file",
    description: "Read a skill file by path relative to the skill folder (e.g. references/failure-playbook.md). Long files come in parts: pass offset (first line, from 1) and limit (lines) to read on.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } },
      required: ["path"],
    },
  },
  {
    name: "find_in_skill",
    description: "Find lines in the skill's files (a regular expression, case-insensitive): up to 50 matches as file:line: text. Use it to find a step's row or a playbook entry before reading around it.",
    input_schema: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string", description: "Optional: a folder or file to search in." } },
      required: ["pattern"],
    },
  },
  {
    name: "list_files",
    description: "List a folder under the work folder's runs/ (e.g. runs, runs/run-01/artifacts).",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "read_file",
    description: "Read a run file under runs/ (e.g. runs/inputs/run-inputs.json). Long files come in parts like read_skill_file.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write a file in this run's folder (path relative to the work folder, e.g. runs/run-01/run-manifest.json); folders are made for you. mode append adds to the end (for .jsonl logs).",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, mode: { type: "string", enum: ["replace", "append"] } },
      required: ["path", "content"],
    },
  },
  {
    name: "copy_file",
    description: "Copy a file under runs/ into this run's folder byte for byte (e.g. the inputs file to its frozen and untouched copies).",
    input_schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] },
  },
  {
    name: "ask",
    description:
      "Ask the admin the questions a step names, all at once, and wait for the answers: { answers: { KEY: value or null } }. Give each its input name as key, the question in plain words, the options when there are set answers, your recommended answer and where it comes from.",
    input_schema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              question: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              recommended: { type: "string" },
              why: { type: "string" },
            },
            required: ["key", "question"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "finish_act",
    description:
      "End this Act once the run's files say how it ended. outcome: completed (the Act's steps are done, with or without notes), blocked (it can't go on until something changes: a stop, a missing licence, a needed org change) or failed. summary: two or three plain sentences for the admin. Refused while a file the end of an Act needs is missing.",
    input_schema: {
      type: "object",
      properties: {
        outcome: { type: "string", enum: ["completed", "blocked", "failed"] },
        summary: { type: "string" },
        run_complete: { type: "boolean", description: "True only when this was the skill's last Act." },
      },
      required: ["outcome", "summary"],
    },
  },
];

const PARALLEL_TOOLS = new Set(["org_read", "api_versions", "now", "read_skill_file", "find_in_skill", "list_files", "read_file"]);

const NUDGE =
  "Carry on with the Act using the tools. If you need an answer from the admin, use ask; if the Act is done or can't go on, update the run's files and call finish_act.";

export const TRIMMED_RESULT = "[Removed to save room. Read it again from the run folder if it was saved, or repeat the call.]";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class Aborted extends Error {
  constructor() {
    super("aborted");
  }
}

const run$ = (file: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  );

/** The folder's git commit and whether files under it have uncommitted edits; null commit outside git. */
export async function gitSkillVersion(dir: string): Promise<SkillVersion> {
  try {
    const commit = (await run$("git", ["-C", dir, "rev-parse", "HEAD"])).trim();
    const dirty = (await run$("git", ["-C", dir, "status", "--porcelain", "--", "."])).trim() !== "";
    return { commit: commit || null, dirty };
  } catch {
    return { commit: null, dirty: false };
  }
}

/** "1.in" → "1"; the Act a stopped run resumes at, from the skill's own resume point. */
export function actFromPointer(pointer: unknown): string | null {
  if (typeof pointer !== "string" && typeof pointer !== "number") return null;
  const m = /^\s*(\d+)/.exec(String(pointer));
  return m ? String(Number(m[1])) : null;
}

function readResumeAct(config: RunnerConfig, runDir: string): string | null {
  if (!config.resume) return null;
  try {
    const data = JSON.parse(fs.readFileSync(resolveInside(runDir, config.resume.file), "utf-8")) as Record<string, unknown>;
    return actFromPointer(data[config.resume.key]);
  } catch {
    return null;
  }
}

/** What's missing or unreadable among the files the end of an Act needs. */
export function checkAfterAct(config: RunnerConfig, runDir: string, act: string): string[] {
  const problems: string[] = [];
  for (const pattern of config.afterAct) {
    const rel = pattern.replaceAll("{act}", act);
    let file: string;
    try {
      file = resolveInside(runDir, rel);
    } catch (e) {
      problems.push(`${rel}: ${message(e)}`);
      continue;
    }
    if (!fs.existsSync(file)) {
      problems.push(`${rel} is missing`);
      continue;
    }
    if (/\.json$/i.test(rel)) {
      try {
        JSON.parse(fs.readFileSync(file, "utf-8"));
      } catch (e) {
        problems.push(`${rel} isn't valid JSON: ${message(e)}`);
      }
    } else if (/\.jsonl$/i.test(rel)) {
      const bad = fs
        .readFileSync(file, "utf-8")
        .split("\n")
        .findIndex((line) => {
          if (!line.trim()) return false;
          try {
            JSON.parse(line);
            return false;
          } catch {
            return true;
          }
        });
      if (bad >= 0) problems.push(`${rel} line ${bad + 1} isn't valid JSON`);
    }
  }
  return problems;
}

/** Rough tokens for a conversation (4 characters a token). */
export function estimateTokens(messages: Message[]): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

/**
 * When the conversation is over `maxTokens`, shrink what's older than its last `keepRecent` messages
 * (the first message, which says what the run is, stays): long tool results become a note and long
 * strings in tool calls (file contents written) are cut. Done all at once so the cached prefix breaks
 * rarely. Blocks are never removed, so tool calls and results stay paired. Returns how many it cut.
 */
export function trimHistory(messages: Message[], maxTokens: number, keepRecent = 16): number {
  if (estimateTokens(messages) <= maxTokens) return 0;
  let cut = 0;
  for (let i = 1; i < messages.length - keepRecent; i++) {
    const m = messages[i];
    if (typeof m.content === "string") continue;
    m.content = m.content.map((b) => {
      if (b.type === "tool_result" && typeof b.content === "string" && b.content.length > 300) {
        cut++;
        return { ...b, content: TRIMMED_RESULT };
      }
      if (b.type === "tool_use" && b.input) {
        const long = Object.entries(b.input).filter(([, v]) => typeof v === "string" && v.length > 300);
        if (!long.length) return b;
        cut++;
        const input = { ...b.input };
        for (const [k, v] of long) input[k] = `[${(v as string).length} characters, removed to save room]`;
        return { ...b, input };
      }
      return b;
    });
  }
  return cut;
}

const blocksOf = (m: Message): ContentBlock[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);

const str = (v: unknown) => (typeof v === "string" ? v : "");
const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function parseQuestions(raw: unknown): SetupQuestion[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("Send at least one question");
  return raw.map((q, i) => {
    const o = (q ?? {}) as Record<string, unknown>;
    const key = str(o.key).trim();
    const question = str(o.question).trim();
    if (!key || !question) throw new Error(`Question ${i + 1} needs a key and the question`);
    return {
      key,
      question,
      ...(Array.isArray(o.options) ? { options: o.options.filter((x): x is string => typeof x === "string") } : {}),
      ...(str(o.recommended) ? { recommended: str(o.recommended) } : {}),
      ...(str(o.why) ? { why: str(o.why) } : {}),
    };
  });
}

interface ActContext {
  run: SetupRun;
  act: string;
  config: RunnerConfig;
  workDir: string;
  /** The run folder relative to the work folder ("runs/run-03"). */
  runRel: string;
  resumed: boolean;
  /** For a resumed run: when it stopped (its last update), and whether Roz closed during it. */
  stopped?: { at: string; cutOff: boolean };
  skillChanged: string | null;
  version: SkillVersion;
}

/** Run one Act of a setup run (a new run, or a stopped one carried on). */
export async function runSetupAct(deps: SetupRunnerDeps, req: SetupActRequest): Promise<SetupActResult> {
  const now = deps.now ?? (() => new Date());
  const skillVersion = deps.skillVersion ?? gitSkillVersion;
  const ctx = req.runId ? await resumeRun(deps, req, skillVersion) : await startRun(deps, req, skillVersion);
  return new ActRun(deps, ctx, req.signal, now, skillVersion).go();
}

async function startRun(deps: SetupRunnerDeps, req: SetupActRequest, skillVersion: (dir: string) => Promise<SkillVersion>): Promise<ActContext> {
  if (!req.workDir || !req.skillDir) throw new Error("A new run needs the work folder and the skill folder");
  const skillDir = fs.realpathSync(req.skillDir);
  const workDir = path.resolve(req.workDir);
  fs.mkdirSync(workDir, { recursive: true });
  const config = loadRunnerConfig(skillDir, req.configFile);
  const act = req.act ?? "0";
  if (Object.keys(config.acts).length && !config.acts[act]) throw new Error(`The runner config names no file for Act ${act}`);
  const holder = deps.store.live(deps.org.username);
  if (holder) throw new SetupRunBusyError(deps.org.username.toLowerCase(), holder.id);
  const version = await skillVersion(skillDir);
  const orgValues = config.orgInputs ? orgInputValues(config.orgInputs, deps.org) : {};
  if (req.inputsFile) {
    const conflicts = orgInputConflicts(req.inputsFile, orgValues);
    if (conflicts.length) throw new Error(`The pre-filled answers name another org: ${conflicts.join("; ")}`);
    placeInputs(workDir, req.inputsFile);
  } else if (Object.keys(orgValues).length) fillOrgInputs(workDir, orgValues);
  const folder = makeRunFolder(workDir);
  const run = deps.store.create({ org: deps.org.username, skillDir, skillCommit: version.commit, skillDirty: version.dirty, runDir: folder.dir, act });
  return { run, act, config, workDir, runRel: `${RUNS_DIR}/${folder.name}`, resumed: false, skillChanged: null, version };
}

async function resumeRun(deps: SetupRunnerDeps, req: SetupActRequest, skillVersion: (dir: string) => Promise<SkillVersion>): Promise<ActContext> {
  const run = deps.store.get(req.runId!);
  if (!run) throw new Error(`No guided setup run ${req.runId}`);
  const org = deps.org.username.toLowerCase();
  if (run.org !== org) throw new Error(`Run ${run.id} belongs to ${run.org}, not ${org}`);
  if (run.status === "running" || run.status === "waiting") throw new SetupRunBusyError(org, run.id);
  if (run.status === "done") throw new Error(`Run ${run.id} has finished`);
  if (req.inputsFile) throw new Error("Pre-filled answers are taken only when a run starts; this run keeps its own copy");
  if (req.skillDir && fs.realpathSync(req.skillDir) !== run.skillDir) throw new Error(`Run ${run.id} uses the skill in ${run.skillDir}`);
  const workDir = path.resolve(run.runDir, "..", "..");
  if (req.workDir && path.resolve(req.workDir) !== workDir) throw new Error(`Run ${run.id} keeps its files in ${workDir}`);
  if (!fs.existsSync(run.runDir)) throw new Error(`The run folder ${run.runDir} is gone`);
  const config = loadRunnerConfig(run.skillDir, req.configFile);
  const act = req.act ?? readResumeAct(config, run.runDir) ?? run.act;
  if (!act) throw new Error("Say which Act to run: the run's files don't say where to carry on");
  if (Object.keys(config.acts).length && !config.acts[act]) throw new Error(`The runner config names no file for Act ${act}`);
  const version = await skillVersion(run.skillDir);
  const skillChanged =
    version.commit !== run.skillCommit
      ? `The skill changed since this run last ran: commit ${run.skillCommit ?? "none"} → ${version.commit ?? "none"}.`
      : version.dirty && !run.skillDirty
        ? "The skill folder has edits that weren't there when this run last ran."
        : null;
  const stopped = { at: run.updatedAt, cutOff: run.error === INTERRUPTED_RUN };
  const updated = deps.store.update(run.id, { status: "running", error: null, act, skillCommit: version.commit, skillDirty: version.dirty });
  return { run: updated, act, config, workDir, runRel: path.relative(workDir, run.runDir).split(path.sep).join("/"), resumed: true, stopped, skillChanged, version };
}

class ActRun {
  private readonly controller = new AbortController();
  private readonly aborted: Promise<never>;
  private readonly runsRoot: string;
  private readonly skillDir: string;
  private savedReads = 0;
  private finished: { outcome: Exclude<SetupActOutcome, "stopped">; summary: string; runComplete: boolean } | null = null;

  constructor(
    private readonly deps: SetupRunnerDeps,
    private readonly ctx: ActContext,
    outer: AbortSignal | undefined,
    private readonly now: () => Date,
    private readonly skillVersion: (dir: string) => Promise<SkillVersion>
  ) {
    this.runsRoot = path.join(ctx.workDir, RUNS_DIR);
    this.skillDir = ctx.run.skillDir;
    this.aborted = new Promise<never>((_, reject) => {
      const stop = () => reject(new Aborted());
      if (this.controller.signal.aborted) stop();
      else this.controller.signal.addEventListener("abort", stop, { once: true });
    });
    this.aborted.catch(() => {});
    if (outer?.aborted) this.controller.abort();
    else outer?.addEventListener("abort", () => this.controller.abort(), { once: true });
  }

  private emit(event: SetupRunEvent) {
    try {
      this.deps.onEvent?.(event);
    } catch {
      // a listener's failure never stops the run
    }
  }

  private setStatus(status: SetupRunStatus, error: string | null = null): SetupRun {
    const run = this.deps.store.update(this.ctx.run.id, { status, error });
    this.emit({ type: "status", runId: run.id, status, act: this.ctx.act, error });
    return run;
  }

  async go(): Promise<SetupActResult> {
    const { run, act } = this.ctx;
    this.emit({ type: "status", runId: run.id, status: "running", act });
    if (this.ctx.skillChanged) this.emit({ type: "warning", runId: run.id, message: this.ctx.skillChanged });
    const maxRounds = this.deps.maxRounds ?? MAX_SETUP_ROUNDS;
    const turnStart = this.now().getTime();
    let rounds = 0;
    const end = (outcome: SetupActOutcome, summary: string, status: SetupRunStatus, error: string | null): SetupActResult => ({
      run: this.setStatus(status, error),
      act,
      outcome,
      summary,
      rounds,
    });
    try {
      const system = this.systemPrompt();
      const messages: Message[] = [{ role: "user", content: this.firstMessage() }];
      let nudges = 0;
      while (!this.finished) {
        if (this.controller.signal.aborted) throw new Aborted();
        if (rounds >= maxRounds) {
          const why = `Paused after ${rounds} requests; resume the run to carry on with Act ${act}.`;
          return end("stopped", why, "stopped", why);
        }
        trimHistory(messages, 110_000);
        this.emit({ type: "round", runId: run.id, round: rounds });
        const started = Date.now();
        let firstChunkMs: number | undefined;
        const onChunk = (chunk: StreamChunk) => {
          if (firstChunkMs === undefined && (chunk.type === "text_delta" || chunk.type === "tool_use_start")) firstChunkMs = Date.now() - started;
          if (chunk.type === "text_delta" && chunk.text && !this.controller.signal.aborted) this.emit({ type: "text", runId: run.id, text: chunk.text });
        };
        const response = await Promise.race([
          this.deps.llm.chat(system, messages, SETUP_TOOLS, { model: this.deps.model, maxTokens: MAX_TOKENS, cache: this.deps.cache ?? process.env.LSC_SETUP_CACHE !== "0", signal: this.controller.signal }, onChunk),
          this.aborted,
        ]);
        this.deps.recordUsage?.(
          usageRow(`setup:${run.id}`, `${act}:${turnStart}`, { round: rounds, model: this.deps.model, usage: response.usage, ms: Date.now() - started, firstChunkMs })
        );
        rounds++;
        messages.push({ role: "assistant", content: response.content });
        const calls = blocksOf(response).filter((b) => b.type === "tool_use");
        if (!calls.length) {
          if (++nudges > MAX_NUDGES) {
            const why = `The model stopped without finishing Act ${act}; resume the run to try again.`;
            return end("stopped", why, "stopped", why);
          }
          messages.push({ role: "user", content: NUDGE });
          continue;
        }
        nudges = 0;
        messages.push({ role: "user", content: await this.runTools(calls) });
      }
      const done = this.finished;
      const after = await this.skillVersion(this.skillDir);
      if (after.commit !== this.ctx.version.commit || after.dirty !== this.ctx.version.dirty) {
        this.emit({ type: "warning", runId: run.id, message: `The skill folder changed during Act ${act} (commit ${this.ctx.version.commit ?? "none"} → ${after.commit ?? "none"}${after.dirty ? ", with edits" : ""}).` });
        this.deps.store.update(run.id, { skillCommit: after.commit, skillDirty: after.dirty });
      }
      if (done.outcome === "completed") return end("completed", done.summary, done.runComplete ? "done" : "stopped", null);
      if (done.outcome === "blocked") return end("blocked", done.summary, "stopped", done.summary);
      return end("failed", done.summary, "failed", done.summary);
    } catch (e) {
      if (e instanceof Aborted || this.controller.signal.aborted) {
        const why = `Stopped before Act ${act} finished.`;
        return end("stopped", why, "stopped", why);
      }
      const why = message(e);
      return end("stopped", why, "stopped", why);
    }
  }

  private systemPrompt(): string[] {
    const file = (rel: string) => `<skill-file path="${rel}">\n${fs.readFileSync(resolveInside(this.skillDir, rel), "utf-8").trimEnd()}\n</skill-file>`;
    const preload = this.ctx.config.preload.length ? this.ctx.config.preload : fs.existsSync(path.join(this.skillDir, "SKILL.md")) ? ["SKILL.md"] : [];
    const actFile = this.ctx.config.acts[this.ctx.act];
    return [RUNNER_GUIDE, preload.map(file).join("\n\n"), actFile ? `The Act to run now:\n\n${file(actFile)}` : ""].filter(Boolean);
  }

  private firstMessage(): string {
    const { org } = this.deps;
    const { act, runRel, resumed, stopped, workDir } = this.ctx;
    const others = listRunFolders(workDir)
      .map((f) => f.name)
      .filter((n) => `${RUNS_DIR}/${n}` !== runRel);
    const inputs = fs.existsSync(path.join(workDir, INPUTS_FILE));
    const lines = [
      `Org connection: ${[org.alias && `alias ${org.alias}`, `username ${org.username}`, org.instanceUrl && `instance URL ${org.instanceUrl}`].filter(Boolean).join(", ")}. Roz is logged in as this user.`,
      `Work folder (WORK_DIR): ${workDir}`,
      resumed
        ? `This run's folder is ${runRel}/. ${stopped?.cutOff ? `Roz closed during the Act; the run was marked stopped at ${stopped.at}, when Roz started again.` : `The run stopped at ${stopped?.at}.`} Read its files and carry on from where they say, without redoing finished steps. Where the skill keeps time, count the time from then until now as waiting on the admin.`
        : `This run's folder is ${runRel}/ (just made, with artifacts/ and nothing else). The admin chose to start a new run, so don't ask whether to resume an earlier one.${others.length ? ` Earlier run folders: ${others.join(", ")}.` : ""}`,
      inputs ? `Pre-filled answers are in ${INPUTS_FILE}.` : "There are no pre-filled answers.",
      this.ctx.skillChanged ? `${this.ctx.skillChanged} Re-read any skill file you rely on rather than trusting what the run's files say about it.` : "",
      `Started at ${this.now().toISOString()}.`,
      `Run Act ${act} now. When it's done, or it can't go on, call finish_act.`,
    ];
    return lines.filter(Boolean).join("\n");
  }

  private async runTools(calls: ContentBlock[]): Promise<ContentBlock[]> {
    const results: ContentBlock[] = new Array(calls.length);
    let i = 0;
    while (i < calls.length) {
      if (PARALLEL_TOOLS.has(calls[i].name ?? "")) {
        let j = i;
        while (j < calls.length && j - i < PARALLEL && PARALLEL_TOOLS.has(calls[j].name ?? "")) j++;
        const batch = calls.slice(i, j);
        const done = await Promise.all(batch.map((c) => this.runTool(c)));
        done.forEach((r, k) => (results[i + k] = r));
        i = j;
      } else {
        results[i] = await this.runTool(calls[i]);
        i++;
      }
    }
    return results;
  }

  private async runTool(call: ContentBlock): Promise<ContentBlock> {
    const name = call.name ?? "";
    const input = (call.input ?? {}) as Record<string, unknown>;
    const started = Date.now();
    let text: string;
    let isError = false;
    if (this.finished) {
      text = "Not run: the Act has already finished.";
      isError = true;
    } else {
      try {
        text = await this.tool(name, input);
      } catch (e) {
        if (e instanceof Aborted || this.controller.signal.aborted) throw new Aborted();
        text = message(e);
        isError = true;
      }
    }
    this.emit({ type: "tool", runId: this.ctx.run.id, name, detail: detailOf(name, input), ok: !isError, ms: Date.now() - started });
    return { type: "tool_result", tool_use_id: call.id, content: text, is_error: isError };
  }

  private runDir(): string {
    return this.ctx.run.runDir;
  }

  /** A run path from the model ("runs/run-03/x.json") as a path inside this run's folder. */
  private inRun(rel: string): string {
    const target = resolveInside(this.ctx.workDir, relativeTo(this.ctx.workDir, rel));
    const runDir = fs.realpathSync(this.runDir());
    if (target !== runDir && !target.startsWith(runDir + path.sep)) throw new Error(`You can write only inside ${this.ctx.runRel}/`);
    return path.relative(runDir, target);
  }

  /** A run path from the model as a path under runs/. */
  private underRuns(rel: string): string {
    const target = resolveInside(this.ctx.workDir, relativeTo(this.ctx.workDir, rel));
    const root = fs.realpathSync(this.runsRoot);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Run files are under ${RUNS_DIR}/`);
    return target;
  }

  private async tool(name: string, input: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "org_read":
        return this.orgRead(input);
      case "api_versions":
        return JSON.stringify(await Promise.race([this.deps.studio("studio_api_version", {}, ORG_READ_TIMEOUT_MS, this.controller.signal), this.aborted]));
      case "now":
        return JSON.stringify({ utc: this.now().toISOString() });
      case "read_skill_file":
        return readLines(resolveInside(this.skillDir, relativeTo(this.skillDir, str(input.path))), int(input.offset), int(input.limit));
      case "find_in_skill": {
        const start = str(input.path) ? resolveInside(this.skillDir, relativeTo(this.skillDir, str(input.path))) : fs.realpathSync(this.skillDir);
        if (!str(input.pattern)) throw new Error("Give a pattern");
        return findInFiles(fs.realpathSync(this.skillDir), start, str(input.pattern));
      }
      case "list_files":
        return listFolder(this.underRuns(str(input.path) || RUNS_DIR));
      case "read_file":
        return readLines(this.underRuns(str(input.path)), int(input.offset), int(input.limit));
      case "write_file": {
        const mode = input.mode === "append" ? "append" : "replace";
        if (typeof input.content !== "string") throw new Error("Send the content as text");
        writeInside(this.runDir(), this.inRun(str(input.path)), dataFileContent(str(input.path), input.content, mode), mode);
        return `${mode === "append" ? "Added to" : "Wrote"} ${str(input.path)}.`;
      }
      case "copy_file": {
        const from = this.underRuns(str(input.from));
        const rel = this.inRun(str(input.to));
        if (fs.statSync(from).isDirectory()) throw new Error(`${str(input.from)} is a folder`);
        writeInside(this.runDir(), rel, fs.readFileSync(from));
        return `Copied ${str(input.from)} to ${str(input.to)}.`;
      }
      case "ask":
        return this.ask(input);
      case "finish_act":
        return this.finish(input);
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  private async orgRead(input: Record<string, unknown>): Promise<string> {
    const p = str(input.path);
    if (!p) throw new Error("Give the path to read");
    const params = input.params && typeof input.params === "object" ? Object.fromEntries(Object.entries(input.params as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
    // Number big answers before the call so reads made side by side keep their order.
    const n = ++this.savedReads;
    const answer = (await Promise.race([this.deps.studio("studio_org_read", { path: p, ...(params ? { params } : {}) }, ORG_READ_TIMEOUT_MS, this.controller.signal), this.aborted])) as {
      ok?: boolean;
      data?: unknown;
    } & Record<string, unknown>;
    const keep = answer && answer.ok === true ? answer.data : answer;
    let savedTo: string | null = null;
    const save = (rel: string) => {
      writeInside(this.runDir(), rel, `${JSON.stringify(keep, null, 2)}\n`);
      savedTo = `${this.ctx.runRel}/${rel.split(path.sep).join("/")}`;
    };
    if (str(input.save_as)) save(this.inRun(str(input.save_as).startsWith(`${RUNS_DIR}/`) ? str(input.save_as) : `${this.ctx.runRel}/${str(input.save_as)}`));
    const text = JSON.stringify(answer);
    if (text.length <= MAX_RESULT_CHARS) return savedTo ? `${text}\n(Saved to ${savedTo}.)` : text;
    if (!savedTo) save(path.join("artifacts", "org-reads", `${String(n).padStart(3, "0")}.json`));
    return `${JSON.stringify({ ok: answer.ok, version: answer.version, path: answer.path, bytes: answer.bytes, savedTo })}\nThe answer is ${text.length} characters, too long to show; the full response is in ${savedTo}. Read the parts you need with read_file. It starts:\n${text.slice(0, PREVIEW_CHARS)}`;
  }

  private async ask(input: Record<string, unknown>): Promise<string> {
    const questions = parseQuestions(input.questions);
    const askedAt = this.now();
    this.setStatus("waiting");
    let answers: SetupAnswers;
    try {
      answers = await Promise.race([this.deps.ask(questions, this.controller.signal), this.aborted]);
    } finally {
      if (!this.controller.signal.aborted) this.setStatus("running");
    }
    const answeredAt = this.now();
    const full: SetupAnswers = Object.fromEntries(questions.map((q) => [q.key, answers[q.key] ?? null]));
    return JSON.stringify({
      answers: full,
      askedAt: askedAt.toISOString(),
      answeredAt: answeredAt.toISOString(),
      waitedMinutes: Math.round(((answeredAt.getTime() - askedAt.getTime()) / 60_000) * 10) / 10,
    });
  }

  private finish(input: Record<string, unknown>): string {
    const outcome = input.outcome;
    if (outcome !== "completed" && outcome !== "blocked" && outcome !== "failed") throw new Error("outcome is completed, blocked or failed");
    const summary = str(input.summary).trim();
    if (!summary) throw new Error("Give a short summary for the admin");
    const problems = checkAfterAct(this.ctx.config, this.runDir(), this.ctx.act);
    if (problems.length) throw new Error(`Not finished; fix these first:\n- ${problems.join("\n- ")}`);
    this.finished = { outcome, summary, runComplete: input.run_complete === true };
    return "Act finished.";
  }
}

/** An absolute path inside `root` (the model copies WORK_DIR from its first message) as a relative one; anything else unchanged. */
export function relativeTo(root: string, p: string): string {
  if (!path.isAbsolute(p)) return p;
  for (const r of new Set([path.resolve(root), fs.realpathSync(root)])) {
    if (p === r) return ".";
    if (p.startsWith(r + path.sep)) return path.relative(r, p);
  }
  return p;
}

function detailOf(name: string, input: Record<string, unknown>): string {
  if (name === "org_read") {
    const q = (input.params as Record<string, unknown> | undefined)?.q;
    return `${str(input.path)}${typeof q === "string" ? ` ${q.replace(/\s+/g, " ").slice(0, 120)}` : ""}`;
  }
  if (name === "ask") return Array.isArray(input.questions) ? (input.questions as Array<{ key?: string }>).map((q) => q?.key).join(", ") : "";
  if (name === "finish_act") return str(input.outcome);
  if (name === "copy_file") return `${str(input.from)} → ${str(input.to)}`;
  if (name === "find_in_skill") return str(input.pattern);
  return str(input.path);
}
