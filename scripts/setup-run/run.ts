/**
 * Guided setup runner, from the command line: runs one Act of a setup skill against a Salesforce org
 * with the app's runner (`src-electron/engine/setup-runner.ts`), the org's MCP server and the model
 * connection, and keeps the run in a SQLite file so it can be resumed.
 *
 *   npx tsx scripts/setup-run/run.ts --org my-org --skill <skill folder> --work <work folder>
 *        [--config runner.json] [--inputs run-inputs.json] [--answers answers.yaml] [--act 0]
 *        [--model claude-sonnet-5-5] [--max-rounds 250] [--no-cache] [--db runs.sqlite] [--log events.jsonl]
 *        [--server <MCP server script>]
 *   npx tsx scripts/setup-run/run.ts --org my-org --resume <run id | last> [--config …] [--answers …] [--act N]
 *   npx tsx scripts/setup-run/run.ts --org my-org --list [--db runs.sqlite]
 *
 * Questions the skill asks are answered from --answers (YAML or JSON, key: value; "(recommended)" takes the
 * model's recommended answer, "(recommended) X" falls back to X when it gives none) when it has the key,
 * else typed in at the terminal, else left unanswered. Ctrl-C stops the Act (the run can be resumed);
 * a second Ctrl-C quits at once, which leaves the run to be marked interrupted on the next start.
 *
 * The model connection is ANTHROPIC_API_KEY when set, else Claude Code's gateway (~/.claude/settings.json),
 * as the app finds them. Every run costs real tokens. The MCP server is this checkout's dist/index.js
 * (`npm run build`), else the committed mcp-server/index.mjs, unless --server names another build.
 */
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import { parse as parseYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createProvider, DEFAULT_CLAUDE_MODEL } from "../../src-electron/llm/create.js";
import type { LLMProvider } from "../../src-electron/llm/provider.js";
import { serverEnv } from "../../src-electron/mcp/client.js";
import { createSetupRunStore, type SetupRun, type SetupRunStore } from "../../src-electron/engine/setup-run-store.js";
import { runSetupAct, type SetupAnswers, type SetupOrg, type SetupQuestion, type SetupRunEvent } from "../../src-electron/engine/setup-runner.js";
import { ensureUsageTable, formatUsage, insertUsage, sumUsage, type UsageRow } from "../../src-electron/engine/usage-store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface Args {
  org?: string;
  skill?: string;
  work?: string;
  config?: string;
  inputs?: string;
  answers?: string;
  act?: string;
  resume?: string;
  model?: string;
  maxRounds?: number;
  cache: boolean;
  db: string;
  log?: string;
  server?: string;
  list: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { cache: true, list: false, db: path.join(os.homedir(), ".lsc-studio", "setup-runs.sqlite") };
  const value = (i: number) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${argv[i]} needs a value`);
    return v;
  };
  const file = (p: string) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-cache") args.cache = false;
    else if (a === "--list") args.list = true;
    else if (a === "--org") args.org = value(i++);
    else if (a === "--skill") args.skill = file(value(i++));
    else if (a === "--work") args.work = file(value(i++));
    else if (a === "--config") args.config = file(value(i++));
    else if (a === "--inputs") args.inputs = file(value(i++));
    else if (a === "--answers") args.answers = file(value(i++));
    else if (a === "--act") args.act = value(i++);
    else if (a === "--resume") args.resume = value(i++);
    else if (a === "--model") args.model = value(i++);
    else if (a === "--db") args.db = file(value(i++));
    else if (a === "--log") args.log = file(value(i++));
    else if (a === "--server") args.server = file(value(i++));
    else if (a === "--max-rounds") {
      const n = Number(value(i++));
      if (!Number.isInteger(n) || n < 1) throw new Error("--max-rounds takes a whole number above 0");
      args.maxRounds = n;
    } else throw new Error(`Unknown option ${a}`);
  }
  if (!args.org) throw new Error("--org is required");
  if (!args.list && !args.resume && (!args.skill || !args.work)) throw new Error("A new run needs --skill and --work (or --resume <run id>)");
  if (args.resume && (args.skill || args.work || args.inputs)) throw new Error("--skill, --work and --inputs are for new runs; a resumed run keeps its own");
  return args;
}

/** The org's username and instance, from the sf CLI. Only those two fields are read; the output is never printed. */
function resolveOrg(org: string): Promise<SetupOrg> {
  return new Promise((resolve, reject) => {
    execFile("sf", ["org", "display", "--target-org", org, "--json"], { env: { ...process.env, SF_TEMP_SHOW_SECRETS: "false" }, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      try {
        const result = (JSON.parse(stdout) as { result?: { username?: string; instanceUrl?: string; alias?: string } }).result;
        if (!result?.username) return reject(new Error(`The sf CLI has no login for ${org}`));
        resolve({ username: result.username, alias: result.alias ?? (org === result.username ? undefined : org), instanceUrl: result.instanceUrl });
      } catch {
        reject(new Error(`The sf CLI has no login for ${org}`));
      }
    });
  });
}

/** One process at a time per database: a second one would mark the first one's live run as interrupted. */
function lockDb(db: string): () => void {
  const lock = `${db}.lock`;
  try {
    const pid = Number(fs.readFileSync(lock, "utf-8"));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        throw new Error(`Another run (process ${pid}) is using ${db}; wait for it or stop it first`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  fs.writeFileSync(lock, String(process.pid));
  return () => {
    try {
      if (fs.readFileSync(lock, "utf-8") === String(process.pid)) fs.unlinkSync(lock);
    } catch {
      /* already gone */
    }
  };
}

async function startServer(org: string, server: string | undefined, signal: AbortSignal) {
  const script = server ?? [path.join(ROOT, "dist/index.js"), path.join(ROOT, "mcp-server/index.mjs")].find((p) => fs.existsSync(p));
  if (!script || !fs.existsSync(script)) throw new Error(server ? `No MCP server at ${server}` : "No MCP server build: run `npm run build` or `npm run bundle`.");
  // Run it from its own checkout (dist/ and mcp-server/ both sit one level down).
  const cwd = path.resolve(path.dirname(script), "..");
  // As the app starts it (src-electron/mcp/client.ts): LSC_STUDIO_FIXES registers studio_org_read. The model
  // only gets the runner's own tools, never the server's.
  const transport = new StdioClientTransport({ command: process.execPath, args: [script], cwd, env: { ...serverEnv(process.env), LSC_STUDIO_FIXES: "1" }, stderr: "ignore" });
  const client = new Client({ name: "lsc-setup-run", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    if (!listed.tools.some((t) => t.name === "studio_org_read")) throw new Error(`The MCP server at ${script} has no studio_org_read tool; build one that has it.`);
    const set = await client.callTool({ name: "set_target_org", arguments: { org } });
    const setText = (set.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    if (set.isError || /^Failed|not found/i.test(setText)) throw new Error(`set_target_org ${org}: ${setText}`);
  } catch (e) {
    // Close the server, or its child process keeps this script (and the database lock) alive.
    await client.close().catch(() => undefined);
    throw e;
  }
  const studio = async (tool: string, input: Record<string, unknown>, timeoutMs?: number, callSignal?: AbortSignal): Promise<unknown> => {
    // The signal cancels a call still in flight when the run stops. Without it the SDK keeps the call's
    // timer after close (up to 2 minutes for an org read), and this script waits for it before exiting.
    // The run's own signal follows this script's, so either one is enough.
    const r = await client.callTool({ name: tool, arguments: input }, undefined, { timeout: timeoutMs ?? 60_000, signal: callSignal ?? signal });
    const text = ((r.content as Array<{ type: string; text?: string }>) ?? []).find((c) => c.type === "text")?.text ?? "";
    if (r.isError) throw new Error(text || `${tool} failed`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${tool} didn't answer with JSON: ${text.slice(0, 200)}`);
    }
  };
  return { client, studio };
}

function modelProvider(): { llm: LLMProvider; label: string } {
  if (process.env.ANTHROPIC_API_KEY) return { llm: createProvider({ kind: "anthropic" } as never, undefined), label: "Anthropic API key" };
  return { llm: createProvider({ kind: "claude-code" } as never, undefined), label: "Claude Code gateway" };
}

function loadAnswers(file?: string): Record<string, string> {
  if (!file) return {};
  const raw = parseYaml(fs.readFileSync(file, "utf-8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} should map each answer's key to its value`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (v !== null && v !== undefined) out[k] = typeof v === "string" ? v : JSON.stringify(v);
  return out;
}

const time = () => new Date().toTimeString().slice(0, 8);
const say = (line: string) => process.stderr.write(`[${time()}] ${line}\n`);

function prompt(rl: readline.Interface, text: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    rl.question(text, (answer) => {
      signal.removeEventListener("abort", onAbort);
      resolve(answer);
    });
  });
}

/** An answers-file value: "(recommended)" takes the question's recommended answer, else the text after it (if any). */
function presetAnswer(value: string, q: SetupQuestion): string | null {
  const m = /^\(recommended\)\s*(.*)$/s.exec(value);
  if (!m) return value;
  return q.recommended?.trim() || m[1].trim() || null;
}

function asker(preset: Record<string, string>) {
  return async (questions: SetupQuestion[], signal: AbortSignal): Promise<SetupAnswers> => {
    const answers: SetupAnswers = {};
    let rl: readline.Interface | undefined;
    try {
      for (const q of questions) {
        say(`asks ${q.key}: ${q.question}${q.recommended ? ` (recommended: ${q.recommended}${q.why ? `, ${q.why}` : ""})` : ""}`);
        if (q.key in preset) {
          answers[q.key] = presetAnswer(preset[q.key], q);
          say(`  ${q.key} = ${answers[q.key] ?? "(unanswered)"} (from the answers file)`);
          continue;
        }
        if (!process.stdin.isTTY) {
          answers[q.key] = null;
          say(`  ${q.key} left unanswered (not in the answers file, and no terminal to ask)`);
          continue;
        }
        rl ??= readline.createInterface({ input: process.stdin, output: process.stderr });
        const options = q.options?.length ? ` [${q.options.join(" / ")}]` : "";
        const typed = (await prompt(rl, `  ${q.key}${options}${q.recommended ? ` (Enter for ${q.recommended})` : ""}: `, signal)).trim();
        answers[q.key] = typed || q.recommended || null;
      }
    } finally {
      rl?.close();
    }
    return answers;
  };
}

function eventLine(e: SetupRunEvent): string | null {
  switch (e.type) {
    case "status":
      return `run ${e.status} (Act ${e.act})${e.error ? `: ${e.error}` : ""}`;
    case "round":
      return `request ${e.round + 1}`;
    case "text": {
      const t = e.text.trim().replace(/\s+/g, " ");
      return t ? `says: ${t.length > 400 ? `${t.slice(0, 400)}…` : t}` : null;
    }
    case "tool":
      return `${e.ok ? "  " : "! "}${e.name} ${e.detail} (${(e.ms / 1000).toFixed(1)} s)`;
    case "warning":
      return `WARNING ${e.message}`;
  }
}

function listRuns(store: SetupRunStore, org: SetupOrg) {
  const runs = store.list(org.username);
  if (!runs.length) return console.log(`No guided setup runs for ${org.username}.`);
  for (const r of runs) console.log(`${r.id}  ${r.status.padEnd(7)}  Act ${r.act ?? "-"}  ${r.runDir}  ${r.updatedAt}${r.error ? `\n    ${r.error}` : ""}`);
}

function pickRun(store: SetupRunStore, org: SetupOrg, id: string): SetupRun {
  if (id !== "last") {
    const run = store.get(id);
    if (!run) throw new Error(`No guided setup run ${id}`);
    return run;
  }
  const run = store.list(org.username)[0];
  if (!run) throw new Error(`No guided setup runs for ${org.username} to resume`);
  return run;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const org = await resolveOrg(args.org!);
  fs.mkdirSync(path.dirname(args.db), { recursive: true });
  const unlock = lockDb(args.db);
  process.on("exit", unlock);
  const db = new Database(args.db);
  ensureUsageTable(db);
  const store = createSetupRunStore(db);
  const recovered = store.recoverInterrupted();
  if (recovered.runs) say(`${recovered.runs} run(s) left running by an earlier process were marked interrupted${recovered.writes ? `, with ${recovered.writes} unconfirmed org change(s)` : ""}.`);
  if (args.list) return listRuns(store, org);

  const runId = args.resume ? pickRun(store, org, args.resume).id : undefined;
  const preset = loadAnswers(args.answers);
  const { llm, label } = modelProvider();
  const model = args.model ?? DEFAULT_CLAUDE_MODEL;
  say(`org ${org.username}${org.alias ? ` (${org.alias})` : ""}, model ${model} via ${label}${runId ? `, resuming ${runId}` : ""}`);
  const controller = new AbortController();
  const { client, studio } = await startServer(args.org!, args.server, controller.signal);

  const log = args.log ? fs.openSync(args.log, "a") : undefined;
  const usage: UsageRow[] = [];
  let interrupts = 0;
  process.on("SIGINT", () => {
    if (++interrupts > 1) process.exit(130);
    say("Stopping after the current step (Ctrl-C again to quit at once)…");
    controller.abort();
  });

  // The model's text streams in pieces; print it as one line when the next event (or the end) comes.
  let said = "";
  const flushSaid = () => {
    const line = said ? eventLine({ type: "text", runId: "", text: said }) : null;
    said = "";
    if (line) say(line);
  };
  try {
    const result = await runSetupAct(
      {
        llm,
        model,
        studio,
        store,
        org,
        ask: asker(preset),
        maxRounds: args.maxRounds,
        cache: args.cache,
        onEvent: (e) => {
          if (log !== undefined) fs.writeSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
          if (e.type === "text") {
            said += e.text;
            return;
          }
          flushSaid();
          const line = eventLine(e);
          if (line) say(line);
        },
        recordUsage: (row) => {
          usage.push(row);
          insertUsage(db, row);
        },
      },
      { runId, act: args.act, workDir: args.work, skillDir: args.skill, configFile: args.config, inputsFile: args.inputs, signal: controller.signal }
    );
    console.log(`\nAct ${result.act}: ${result.outcome}. ${result.summary}`);
    console.log(`Run ${result.run.id} is ${result.run.status}; its files are in ${result.run.runDir}`);
    console.log(`Model use: ${formatUsage(sumUsage(usage))}`);
    if (result.run.status === "stopped") console.log(`Carry on with: npx tsx scripts/setup-run/run.ts --org ${args.org} --resume ${result.run.id}${args.config ? ` --config ${args.config}` : ""}`);
    process.exitCode = result.outcome === "completed" ? 0 : result.outcome === "stopped" ? 3 : 2;
  } finally {
    flushSaid();
    if (log !== undefined) fs.closeSync(log);
    await client.close().catch(() => undefined);
    db.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
