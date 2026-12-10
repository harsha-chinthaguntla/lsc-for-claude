import fs from "fs";
import path from "path";

/**
 * Files for guided setup runs: the runner config that says how a skill folder is laid out, and safe
 * reads and writes inside the skill folder and the work folder. Every path the model sends is
 * relative; it is refused when it leaves its root, also through a symbolic link.
 *
 * Work folder layout (`<workDir>`): `runs/run-NN/` per run (two digits or more, never reused) and
 * `runs/inputs/run-inputs.json` for answers the admin filled in before the run.
 */

/** How a skill folder is run, from `roz-runner.json` in the skill folder or a file given with the run. */
export interface RunnerConfig {
  /** Skill files read before the first round of every Act, in order (relative to the skill folder). */
  preload: string[];
  /** The file that describes each Act, by the Act's name ("0", "8"). */
  acts: Record<string, string>;
  /** Run-folder files that must exist once an Act ends; `{act}` is the Act's name. `.json` files must parse. */
  afterAct: string[];
  /** Where a stopped run says what comes next: a JSON file in the run folder and its key ("1.in" → Act 1). */
  resume?: { file: string; key: string };
  /**
   * Answers Roz fills in from the run's org when a run starts, by input key: `alias` (the org's alias, else
   * its username), `username` or `instanceUrl`. The skill then doesn't ask for them, and can't be told another org.
   */
  orgInputs?: Record<string, OrgInputSource>;
}

export type OrgInputSource = "alias" | "username" | "instanceUrl";
const ORG_INPUT_SOURCES: readonly OrgInputSource[] = ["alias", "username", "instanceUrl"];

export const RUNNER_CONFIG_FILE = "roz-runner.json";
export const RUNS_DIR = "runs";
export const INPUTS_FILE = "runs/inputs/run-inputs.json";

const RUN_FOLDER = /^run-(\d{2,})$/;

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

const isInside = (root: string, p: string) => p === root || p.startsWith(root + path.sep);

/**
 * The absolute path of `rel` under `root`, refused when it is absolute, empty, or leaves `root`
 * (through `..` or a symbolic link anywhere on the way). The file itself need not exist.
 */
export function resolveInside(root: string, rel: string): string {
  if (typeof rel !== "string" || !rel.trim()) throw new PathError("No path given");
  if (rel.includes("\0")) throw new PathError("Bad path");
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new PathError(`Use a path relative to the folder, not ${rel}`);
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(realRoot, rel);
  if (!isInside(realRoot, target)) throw new PathError(`${rel} is outside the folder`);
  // The deepest part that exists must still be inside once links are followed.
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  if (!isInside(realRoot, fs.realpathSync(probe))) throw new PathError(`${rel} is outside the folder`);
  if (probe === target && fs.lstatSync(target).isSymbolicLink()) throw new PathError(`${rel} is a link`);
  return target;
}

export function loadRunnerConfig(skillDir: string, configFile?: string): RunnerConfig {
  const file = configFile ?? path.join(skillDir, RUNNER_CONFIG_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    if (!configFile && (e as NodeJS.ErrnoException).code === "ENOENT") return { preload: [], acts: {}, afterAct: [] };
    throw new Error(`Can't read the runner config ${file}: ${(e as Error).message}`);
  }
  const c = raw as Partial<RunnerConfig>;
  const strings = (v: unknown, name: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new Error(`Runner config: ${name} must be a list of paths`);
    return v as string[];
  };
  if (c.acts !== undefined && (typeof c.acts !== "object" || c.acts === null || Object.values(c.acts).some((s) => typeof s !== "string")))
    throw new Error("Runner config: acts must map Act names to paths");
  if (c.resume !== undefined && (typeof c.resume?.file !== "string" || typeof c.resume?.key !== "string"))
    throw new Error("Runner config: resume needs file and key");
  if (
    c.orgInputs !== undefined &&
    (typeof c.orgInputs !== "object" || c.orgInputs === null || Array.isArray(c.orgInputs) || Object.values(c.orgInputs).some((v) => !ORG_INPUT_SOURCES.includes(v)))
  )
    throw new Error(`Runner config: orgInputs must map input keys to ${ORG_INPUT_SOURCES.join(", ")}`);
  const config: RunnerConfig = {
    preload: strings(c.preload, "preload"),
    acts: { ...(c.acts ?? {}) },
    afterAct: strings(c.afterAct, "afterAct"),
    ...(c.resume ? { resume: c.resume } : {}),
    ...(c.orgInputs && Object.keys(c.orgInputs).length ? { orgInputs: { ...c.orgInputs } } : {}),
  };
  for (const p of [...config.preload, ...Object.values(config.acts)]) {
    const file = resolveInside(skillDir, p);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`Runner config: ${p} isn't a file in the skill folder`);
  }
  return config;
}

/** The run folders under `<workDir>/runs`, lowest number first. */
export function listRunFolders(workDir: string): Array<{ name: string; n: number }> {
  const dir = path.join(workDir, RUNS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, m: RUN_FOLDER.exec(e.name) }))
    .filter((e): e is { name: string; m: RegExpExecArray } => !!e.m)
    .map((e) => ({ name: e.name, n: Number(e.m[1]) }))
    .sort((a, b) => a.n - b.n);
}

/** Make the next run folder (`runs/run-NN/` with `artifacts/`), one past the highest there. */
export function makeRunFolder(workDir: string): { name: string; dir: string } {
  const runs = path.join(workDir, RUNS_DIR);
  fs.mkdirSync(runs, { recursive: true });
  const last = listRunFolders(workDir).at(-1)?.n ?? 0;
  const name = `run-${String(last + 1).padStart(2, "0")}`;
  const dir = path.join(runs, name);
  fs.mkdirSync(dir); // fails if another run took the number meanwhile
  fs.mkdirSync(path.join(dir, "artifacts"));
  return { name, dir };
}

/**
 * Put the admin's pre-filled answers at `runs/inputs/run-inputs.json`. Refused when a different file is
 * already there: the skill copies it into each new run, so replacing it silently would change what an
 * earlier run's folder says it started from.
 */
export function placeInputs(workDir: string, from: string): string {
  const target = path.join(workDir, INPUTS_FILE);
  const content = fs.readFileSync(from);
  JSON.parse(content.toString("utf-8"));
  if (fs.existsSync(target)) {
    if (fs.readFileSync(target).equals(content)) return target;
    throw new Error(`${target} already holds different answers; move it away or start from the same file`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

/** The values `orgInputs` takes from an org; a source the org has no value for is left out. */
export function orgInputValues(orgInputs: Record<string, OrgInputSource>, org: { username: string; alias?: string; instanceUrl?: string }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, source] of Object.entries(orgInputs)) {
    const value = source === "alias" ? org.alias || org.username : source === "username" ? org.username : org.instanceUrl;
    if (value) out[key] = value;
  }
  return out;
}

/** The `orgInputs` keys a pre-filled answers file gives another value for than the run's org. */
export function orgInputConflicts(from: string, values: Record<string, string>): string[] {
  const parsed = JSON.parse(fs.readFileSync(from, "utf-8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const given = parsed as Record<string, unknown>;
  return Object.entries(values)
    .filter(([key, value]) => given[key] !== undefined && given[key] !== null && given[key] !== value)
    .map(([key, value]) => `${key} is ${JSON.stringify(given[key])} there, but this run is on ${value}`);
}

/**
 * Write the org's values into `runs/inputs/run-inputs.json`, keeping the other answers there. The work
 * folder belongs to one org, so a value that changed (a new alias) is that org's current one.
 */
export function fillOrgInputs(workDir: string, values: Record<string, string>): string {
  const target = path.join(workDir, INPUTS_FILE);
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(target)) {
    const parsed = JSON.parse(fs.readFileSync(target, "utf-8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${target} isn't a JSON object`);
    existing = parsed as Record<string, unknown>;
  }
  if (Object.entries(values).every(([k, v]) => existing[k] === v) && fs.existsSync(target)) return target;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ ...existing, ...values }, null, 2) + "\n");
  return target;
}

export const MAX_READ_CHARS = 60_000;

/** Lines `offset`… of a text file (1-based), at most `limit` lines and `MAX_READ_CHARS` characters. */
export function readLines(file: string, offset = 1, limit?: number): string {
  const stat = fs.statSync(file);
  if (stat.isDirectory()) throw new PathError("That's a folder; use list_files");
  const lines = fs.readFileSync(file, "utf-8").split("\n");
  const start = Math.max(1, Math.floor(offset));
  if (start > lines.length) return `(The file has ${lines.length} lines.)`;
  const end = Math.min(lines.length, limit ? start + Math.max(1, Math.floor(limit)) - 1 : lines.length);
  let out = "";
  let last = start - 1;
  for (let i = start; i <= end; i++) {
    const line = lines[i - 1];
    if (out.length + line.length + 1 > MAX_READ_CHARS) {
      if (i === start) {
        out = line.slice(0, MAX_READ_CHARS);
        last = i;
        return `${out}\n(Line ${i} is longer than ${MAX_READ_CHARS} characters; only its start is shown.)`;
      }
      break;
    }
    out += (i > start ? "\n" : "") + line;
    last = i;
  }
  const whole = start === 1 && last === lines.length;
  return whole ? out : `${out}\n(Lines ${start}–${last} of ${lines.length}.${last < lines.length ? ` Read on with offset ${last + 1}.` : ""})`;
}

export function listFolder(dir: string, max = 500): string {
  if (!fs.statSync(dir).isDirectory()) throw new PathError("That's a file; use read_file");
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const rows = entries.slice(0, max).map((e) => (e.isDirectory() ? `${e.name}/` : `${e.name} (${fs.statSync(path.join(dir, e.name)).size} bytes)`));
  if (entries.length > max) rows.push(`… and ${entries.length - max} more`);
  return rows.length ? rows.join("\n") : "(empty)";
}

const SEARCHABLE = /\.(md|json|ya?ml|txt|csv)$/i;

/** Lines matching `pattern` (a regular expression, else plain text; case-insensitive) under `dir`. */
export function findInFiles(root: string, start: string, pattern: string, max = 50): string {
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const hits: string[] = [];
  let more = 0;
  const visit = (p: string) => {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) if (!name.startsWith(".")) visit(path.join(p, name));
      return;
    }
    if (!SEARCHABLE.test(p)) return;
    const lines = fs.readFileSync(p, "utf-8").split("\n");
    lines.forEach((line, i) => {
      if (!re.test(line)) return;
      if (hits.length >= max) more++;
      else hits.push(`${path.relative(root, p)}:${i + 1}: ${line.trim().slice(0, 300)}`);
    });
  };
  visit(start);
  if (!hits.length) return "No matches.";
  return more ? `${hits.join("\n")}\n(${more} more matches; narrow the search.)` : hits.join("\n");
}

export const MAX_WRITE_BYTES = 2_000_000;

/** A Salesforce session id or an auth header: never written to run files. */
const SECRET = /00D[a-zA-Z0-9]{12,15}![a-zA-Z0-9._]{20,}|\bBearer\s+[a-zA-Z0-9._!-]{20,}|"(access_token|refresh_token)"\s*:\s*"[^"]+"/;

export function looksLikeSecret(text: string): boolean {
  return SECRET.test(text);
}

/** Write (or append to) a file inside `root`, making its folders. A Buffer is written byte for byte. */
export function writeInside(root: string, rel: string, content: string | Buffer, mode: "replace" | "append" = "replace"): string {
  if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new PathError(`More than ${MAX_WRITE_BYTES} bytes; split it`);
  if (looksLikeSecret(typeof content === "string" ? content : content.toString("utf-8"))) throw new PathError("The content looks like it holds a login token; leave it out");
  const target = resolveInside(root, rel);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) throw new PathError(`${rel} is a folder`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (mode === "append") fs.appendFileSync(target, content);
  else fs.writeFileSync(target, content);
  return target;
}

/**
 * What the model writes to a data file has to parse, so a run is never left with a manifest the next
 * resume can't read: a .json file is written whole and must be JSON; a .jsonl write must be one JSON
 * value per line and gets its closing newline, so the next append starts on a line of its own.
 * Returns the content to write. (copy_file keeps its byte-for-byte copies and isn't checked.)
 */
export function dataFileContent(rel: string, content: string, mode: "replace" | "append"): string {
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".json") {
    if (mode === "append") throw new PathError(`${rel} is JSON, and adding to its end would break it. Write the whole file`);
    try {
      JSON.parse(content);
    } catch (e) {
      throw new PathError(`${rel} isn't valid JSON (${e instanceof Error ? e.message : String(e)}). Nothing was written`);
    }
    return content;
  }
  if (ext !== ".jsonl") return content;
  content.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      JSON.parse(line);
    } catch {
      throw new PathError(`Line ${i + 1} of what you sent for ${rel} isn't valid JSON (one JSON value per line). Nothing was written`);
    }
  });
  return content && !content.endsWith("\n") ? `${content}\n` : content;
}
