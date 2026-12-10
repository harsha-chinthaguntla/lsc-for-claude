import { createHash, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import type { LLMProvider } from "../llm/provider.js";
import type { SetupRun, SetupRunStore } from "./setup-run-store.js";
import { SetupRunBusyError } from "./setup-run-store.js";
import {
  runSetupAct,
  type SetupActOutcome,
  type SetupAnswers,
  type SetupOrg,
  type SetupQuestion,
  type SetupRunEvent,
  type SetupRunnerDeps,
  type SkillVersion,
} from "./setup-runner.js";
import type { UsageRow } from "./usage-store.js";

/**
 * Guided setup runs in the app: starts, resumes and stops runs (setup-runner.ts), keeps each one on the
 * org it started in whatever org is selected later, and holds the questions a run is waiting on until
 * the admin answers them in the window. No Electron here, so it's tested on its own.
 */

/** The skill a run uses: its folder, and the runner config when it isn't `roz-runner.json` there. */
export interface SetupSkill {
  dir: string;
  config?: string;
}

/** Questions a run is waiting on, as the window shows them. */
export interface SetupAsk {
  askId: string;
  runId: string;
  org: string;
  questions: SetupQuestion[];
  askedAt: string;
}

export type SetupRunsEvent =
  | SetupRunEvent
  | { type: "ask"; runId: string; ask: SetupAsk }
  /** The questions were answered, or the run stopped while waiting on them. */
  | { type: "ask-closed"; runId: string; askId: string }
  | { type: "ended"; runId: string; act: string; outcome: SetupActOutcome; summary: string; rounds: number };

export interface SetupRunsDeps {
  llm: () => LLMProvider | null;
  model: () => string | undefined;
  /** Calls a Studio tool on `org`'s own server, never the selected org's; parsed JSON, throws on a tool error. */
  call: (org: SetupOrg, tool: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => Promise<unknown>;
  /** The org a username is logged in as now (alias, instance URL), or null when that login is gone. */
  resolveOrg: (username: string) => Promise<SetupOrg | null>;
  store: SetupRunStore;
  /** Each org's work folder is a folder under this one. */
  workRoot: string;
  skill: () => SetupSkill | null;
  emit: (org: string, event: SetupRunsEvent) => void;
  recordUsage?: (row: UsageRow) => void;
  skillVersion?: (dir: string) => Promise<SkillVersion>;
  now?: () => Date;
  /** The runner, replaced in tests. */
  runAct?: typeof runSetupAct;
}

interface LiveRun {
  org: string;
  controller: AbortController;
  done: Promise<void>;
}

interface WaitingAsk extends SetupAsk {
  resolve: (answers: SetupAnswers) => void;
}

/** How long quitting waits for runs to save that they stopped. */
const STOP_ALL_MS = 3_000;

export const NO_SKILL = "No guided setup skill folder is set.";

/** The work folder for an org: one per username, named by a hash so no username is in the path. */
export function orgWorkDir(workRoot: string, username: string): string {
  return path.join(workRoot, createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, 12));
}

/** The skill folder from settings, else `LSC_SETUP_SKILL_DIR` (and `LSC_SETUP_RUNNER_CONFIG`). */
export function setupSkillFrom(setting: SetupSkill | undefined, env: NodeJS.ProcessEnv = process.env): SetupSkill | null {
  if (setting?.dir) return { dir: setting.dir, ...(setting.config ? { config: setting.config } : {}) };
  const dir = env.LSC_SETUP_SKILL_DIR;
  if (!dir) return null;
  return { dir, ...(env.LSC_SETUP_RUNNER_CONFIG ? { config: env.LSC_SETUP_RUNNER_CONFIG } : {}) };
}

export class SetupRuns {
  private readonly live = new Map<string, LiveRun>();
  private readonly asks = new Map<string, WaitingAsk>();
  /** Orgs with a run being set up, before the store has it. */
  private readonly starting = new Set<string>();

  constructor(private readonly deps: SetupRunsDeps) {}

  list(org: string): SetupRun[] {
    return this.deps.store.list(org.toLowerCase());
  }

  get(runId: string): SetupRun | null {
    return this.deps.store.get(runId);
  }

  /** Orgs that have a run going, whose servers must stay up. */
  liveOrgs(): string[] {
    return [...new Set([...this.live.values()].map((r) => r.org))];
  }

  /** Questions runs are waiting on, oldest first. */
  pending(): SetupAsk[] {
    return [...this.asks.values()].map(({ resolve: _resolve, ...ask }) => ask);
  }

  /** Start a new run on `org` (the org selected now); resolves once the run exists. */
  async start(org: SetupOrg, opts: { act?: string } = {}): Promise<{ runId: string }> {
    const skill = this.deps.skill();
    if (!skill) throw new Error(NO_SKILL);
    if (!fs.existsSync(skill.dir)) throw new Error(`The guided setup skill folder ${skill.dir} isn't there.`);
    if (skill.config && !fs.existsSync(skill.config)) throw new Error(`The runner config ${skill.config} isn't there.`);
    const key = org.username.toLowerCase();
    if (this.starting.has(key)) throw new SetupRunBusyError(key, "");
    this.starting.add(key);
    try {
      return await this.launch(org, {
        act: opts.act,
        workDir: orgWorkDir(this.deps.workRoot, org.username),
        skillDir: skill.dir,
        configFile: skill.config,
      });
    } finally {
      this.starting.delete(key);
    }
  }

  /** Carry on with a stopped run, on its own org whatever org is selected now. */
  async resume(runId: string, opts: { act?: string } = {}): Promise<{ runId: string }> {
    const run = this.deps.store.get(runId);
    if (!run) throw new Error("That guided setup run is gone.");
    if (this.live.has(runId)) throw new SetupRunBusyError(run.org, runId);
    const org = await this.deps.resolveOrg(run.org);
    if (!org) throw new Error(`The login for ${run.org} is gone; log in to it again to carry on with this run.`);
    // A run never moves to another skill, and the runner config comes with the skill setting.
    const skill = this.deps.skill();
    if (!skill || !samePath(skill.dir, run.skillDir))
      throw new Error(`This run uses the skill in ${run.skillDir}; set that folder as the guided setup skill to carry on with it.`);
    if (skill.config && !fs.existsSync(skill.config)) throw new Error(`The runner config ${skill.config} isn't there.`);
    return this.launch(org, { runId, act: opts.act, configFile: skill.config });
  }

  /** Stop a run and wait until it has saved that it stopped. */
  async stop(runId: string): Promise<SetupRun | null> {
    const live = this.live.get(runId);
    if (live) {
      live.controller.abort();
      await live.done;
    }
    return this.deps.store.get(runId);
  }

  /** Stop every run, for quitting; waits a few seconds at most. */
  async stopAll(): Promise<void> {
    const runs = [...this.live.values()];
    for (const r of runs) r.controller.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(runs.map((r) => r.done)), new Promise((resolve) => (timer = setTimeout(resolve, STOP_ALL_MS)))]);
    clearTimeout(timer);
  }

  /** The admin's answers to a run's questions; every key must be one that was asked. */
  answer(runId: string, askId: string, answers: unknown): { ok: true } | { error: string } {
    const ask = this.asks.get(askId);
    if (!ask || ask.runId !== runId) return { error: "Those questions were already answered, or the run stopped." };
    if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return { error: "Answers must be given by question." };
    const asked = new Set(ask.questions.map((q) => q.key));
    const given = answers as Record<string, unknown>;
    const unknown = Object.keys(given).filter((k) => !asked.has(k));
    if (unknown.length) return { error: `Nothing asked ${unknown.join(", ")}.` };
    const out: SetupAnswers = {};
    for (const q of ask.questions) {
      const v = given[q.key];
      if (v !== undefined && v !== null && typeof v !== "string") return { error: `The answer to ${q.key} must be text.` };
      out[q.key] = typeof v === "string" && v.trim() ? v.trim() : null;
    }
    this.asks.delete(askId);
    ask.resolve(out);
    this.deps.emit(ask.org, { type: "ask-closed", runId, askId });
    return { ok: true };
  }

  private launch(org: SetupOrg, req: { runId?: string; act?: string; workDir?: string; skillDir?: string; configFile?: string }): Promise<{ runId: string }> {
    const llm = this.deps.llm();
    if (!llm) return Promise.reject(new Error("Roz isn't connected to a model yet."));
    const key = org.username.toLowerCase();
    const controller = new AbortController();
    const runAct = this.deps.runAct ?? runSetupAct;
    let runId: string | null = null;
    let finish: () => void = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));

    return new Promise((resolve, reject) => {
      const deps: SetupRunnerDeps = {
        llm,
        model: this.deps.model(),
        store: this.deps.store,
        org,
        studio: (tool, args, timeoutMs, signal) => this.deps.call(org, tool, args, timeoutMs, signal ?? controller.signal),
        ask: (questions, signal) => this.waitForAnswers(key, runId!, questions, signal),
        onEvent: (event) => {
          if (!runId) {
            runId = event.runId;
            this.live.set(runId, { org: key, controller, done });
            resolve({ runId });
          }
          this.deps.emit(key, event);
        },
        recordUsage: this.deps.recordUsage,
        skillVersion: this.deps.skillVersion,
        now: this.deps.now,
      };
      runAct(deps, { ...req, signal: controller.signal }).then(
        (result) => {
          this.settle(result.run.id);
          this.deps.emit(key, { type: "ended", runId: result.run.id, act: result.act, outcome: result.outcome, summary: result.summary, rounds: result.rounds });
          finish();
        },
        (error: unknown) => {
          if (!runId) reject(error);
          else {
            // The run started but couldn't save how it ended (the database went away): say so, and let it be resumed.
            this.settle(runId);
            const message = error instanceof Error ? error.message : String(error);
            this.deps.emit(key, { type: "warning", runId, message: `The run ended with an error: ${message}` });
          }
          finish();
        }
      );
    });
  }

  private settle(runId: string) {
    this.live.delete(runId);
    for (const [id, ask] of this.asks) if (ask.runId === runId) this.asks.delete(id);
  }

  private waitForAnswers(org: string, runId: string, questions: SetupQuestion[], signal: AbortSignal): Promise<SetupAnswers> {
    return new Promise((resolve, reject) => {
      const askId = randomUUID();
      const ask: WaitingAsk = { askId, runId, org, questions, askedAt: (this.deps.now?.() ?? new Date()).toISOString(), resolve };
      const onAbort = () => {
        if (this.asks.delete(askId)) this.deps.emit(org, { type: "ask-closed", runId, askId });
        reject(new Error("Stopped"));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      ask.resolve = (answers) => {
        signal.removeEventListener("abort", onAbort);
        resolve(answers);
      };
      this.asks.set(askId, ask);
      const { resolve: _r, ...shown } = ask;
      this.deps.emit(org, { type: "ask", runId, ask: shown });
    });
  }
}

function samePath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}
