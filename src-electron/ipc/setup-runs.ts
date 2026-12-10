import { app, BrowserWindow, ipcMain } from "electron";
import path from "path";
import type { LLMProvider } from "../llm/provider.js";
import type { McpClient } from "../mcp/client.js";
import { parseStudioResult } from "../engine/app-builder.js";
import { getDb } from "../engine/history.js";
import { insertUsage } from "../engine/usage-store.js";
import { createSetupRunStore, SetupRunBusyError } from "../engine/setup-run-store.js";
import type { SetupOrg } from "../engine/setup-runner.js";
import { SetupRuns, setupSkillFrom, type SetupRunsEvent } from "../engine/setup-runs.js";
import { loadSettings } from "../settings.js";

/**
 * Guided setup runs over IPC (engine/setup-runs.ts). A run is bound to the org selected when it started
 * and talks to that org's own server, so switching orgs in the sidebar never moves it.
 */

export interface SetupRunHandlerDeps {
  mainWindow: BrowserWindow;
  llm: () => LLMProvider | null;
  model: () => string | undefined;
  /** The org selected now (`expired` when the sf CLI can't refresh its login); null when there's none. */
  selectedOrg: () => Promise<(SetupOrg & { expired?: boolean }) | null>;
  /** The org a username is logged in as now; null when that login is gone. */
  resolveOrg: (username: string) => Promise<SetupOrg | null>;
  /** That org's server (started if it isn't running); null before the engine has started. */
  orgClient: (org: SetupOrg) => Promise<McpClient | null>;
}

const RUN_ID = /^[0-9a-f-]{36}$/;
const ACT = /^[\w.-]{1,16}$/;

const id = (v: unknown) => (typeof v === "string" && RUN_ID.test(v) ? v : null);

/** `{ act }` from the window; undefined act lets the run pick (Act 0, or where it left off). */
function actOf(opts: unknown): { act?: string } | { error: string } {
  if (opts === undefined || opts === null) return {};
  if (typeof opts !== "object" || Array.isArray(opts)) return { error: "Bad options." };
  const act = (opts as { act?: unknown }).act;
  if (act === undefined || act === null || act === "") return {};
  if (typeof act !== "string" || !ACT.test(act)) return { error: "That isn't an Act the skill names." };
  return { act };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function failure(e: unknown): { error: string; runId?: string } {
  if (e instanceof SetupRunBusyError)
    return { error: "A guided setup run is already going in this org.", ...(e.runId ? { runId: e.runId } : {}) };
  return { error: message(e) };
}

export function registerSetupRunHandlers(deps: SetupRunHandlerDeps): SetupRuns {
  const store = createSetupRunStore(getDb());
  // Runs the app was holding when it last closed (or crashed) can be resumed; say they were cut off.
  store.recoverInterrupted();

  const runs = new SetupRuns({
    llm: deps.llm,
    model: deps.model,
    call: async (org, tool, args, timeoutMs, signal) => {
      const client = await deps.orgClient(org);
      if (!client) throw new Error("Roz's tools haven't started yet.");
      return parseStudioResult(await client.callTool(tool, args, { timeoutMs, signal }));
    },
    resolveOrg: deps.resolveOrg,
    store,
    workRoot: path.join(app.getPath("userData"), "setup-runs"),
    skill: () => setupSkillFrom(loadSettings().setupSkill),
    emit: (org: string, event: SetupRunsEvent) => {
      if (!deps.mainWindow.isDestroyed()) deps.mainWindow.webContents.send("setupRun:event", { org, event });
    },
    recordUsage: (row) => {
      try {
        insertUsage(getDb(), row);
      } catch (e) {
        console.warn("Couldn't record guided setup usage:", message(e));
      }
    },
  });

  ipcMain.handle("setupRun:skill", () => setupSkillFrom(loadSettings().setupSkill));

  ipcMain.handle("setupRun:list", async () => {
    const org = await deps.selectedOrg();
    return org ? runs.list(org.username) : [];
  });

  ipcMain.handle("setupRun:get", (_e, runId: unknown) => {
    const r = id(runId);
    return r ? runs.get(r) : null;
  });

  ipcMain.handle("setupRun:start", async (_e, opts: unknown) => {
    const act = actOf(opts);
    if ("error" in act) return act;
    const selected = await deps.selectedOrg();
    if (!selected) return { error: "Choose an org first." };
    const { expired, ...org } = selected;
    if (expired) return { error: `The login for ${org.alias || org.username} has expired; log in to it again.` };
    try {
      return await runs.start(org, act);
    } catch (e) {
      return failure(e);
    }
  });

  ipcMain.handle("setupRun:resume", async (_e, runId: unknown, opts: unknown) => {
    const r = id(runId);
    if (!r) return { error: "That guided setup run is gone." };
    const act = actOf(opts);
    if ("error" in act) return act;
    try {
      return await runs.resume(r, act);
    } catch (e) {
      return failure(e);
    }
  });

  ipcMain.handle("setupRun:stop", async (_e, runId: unknown) => {
    const r = id(runId);
    return r ? runs.stop(r) : null;
  });

  ipcMain.handle("setupRun:pending", () => runs.pending());

  ipcMain.handle("setupRun:answer", (_e, runId: unknown, askId: unknown, answers: unknown) => {
    const r = id(runId);
    const a = id(askId);
    if (!r || !a) return { error: "Those questions were already answered, or the run stopped." };
    return runs.answer(r, a, answers);
  });

  // Quitting stops the runs first, so each saves that it was stopped rather than being found cut off.
  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting || runs.liveOrgs().length === 0) return;
    event.preventDefault();
    quitting = true;
    void runs.stopAll().finally(() => app.quit());
  });

  return runs;
}
