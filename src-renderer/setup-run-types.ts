/**
 * Guided setup runs as the window sees them. Copies of the main process's types
 * (src-electron/engine/setup-run-store.ts, setup-runner.ts and setup-runs.ts); keep them in step.
 */

export type SetupRunStatus = "running" | "waiting" | "stopped" | "done" | "failed";

export interface SetupRun {
  id: string;
  /** The connection's username, lowercased. */
  org: string;
  skillDir: string;
  skillCommit: string | null;
  skillDirty: boolean;
  runDir: string;
  status: SetupRunStatus;
  act: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SetupSkill {
  dir: string;
  config?: string;
}

export interface SetupQuestion {
  key: string;
  question: string;
  options?: string[];
  recommended?: string;
  why?: string;
}

export interface SetupAsk {
  askId: string;
  runId: string;
  org: string;
  questions: SetupQuestion[];
  askedAt: string;
}

export type SetupActOutcome = "completed" | "blocked" | "failed" | "stopped";

export type SetupRunsEvent =
  | { type: "status"; runId: string; status: SetupRunStatus; act: string; error?: string | null }
  | { type: "round"; runId: string; round: number }
  | { type: "text"; runId: string; text: string }
  | { type: "tool"; runId: string; name: string; detail: string; ok: boolean; ms: number }
  | { type: "warning"; runId: string; message: string }
  | { type: "ask"; runId: string; ask: SetupAsk }
  | { type: "ask-closed"; runId: string; askId: string }
  | { type: "ended"; runId: string; act: string; outcome: SetupActOutcome; summary: string; rounds: number };
