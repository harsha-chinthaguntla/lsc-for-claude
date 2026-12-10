import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  dataFileContent,
  fillOrgInputs,
  findInFiles,
  INPUTS_FILE,
  listFolder,
  listRunFolders,
  loadRunnerConfig,
  looksLikeSecret,
  makeRunFolder,
  MAX_READ_CHARS,
  MAX_WRITE_BYTES,
  orgInputConflicts,
  orgInputValues,
  PathError,
  placeInputs,
  readLines,
  resolveInside,
  writeInside,
} from "../../../src-electron/engine/setup-run-files.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "setup-files-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const put = (rel: string, content: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

describe("resolveInside", () => {
  it("resolves paths inside the root, including ones that don't exist yet", () => {
    fs.mkdirSync(path.join(tmp, "root"));
    expect(resolveInside(path.join(tmp, "root"), "a/b/c.json")).toBe(path.join(tmp, "root", "a", "b", "c.json"));
    expect(resolveInside(path.join(tmp, "root"), "./x/../y.md")).toBe(path.join(tmp, "root", "y.md"));
  });

  it("refuses empty, absolute and escaping paths", () => {
    fs.mkdirSync(path.join(tmp, "root"));
    const root = path.join(tmp, "root");
    expect(() => resolveInside(root, "")).toThrow(PathError);
    expect(() => resolveInside(root, "  ")).toThrow(/No path/);
    expect(() => resolveInside(root, "/etc/hosts")).toThrow(/relative/);
    expect(() => resolveInside(root, "C:\\x")).toThrow(/relative/);
    expect(() => resolveInside(root, "../outside.txt")).toThrow(/outside/);
    expect(() => resolveInside(root, "a/../../outside.txt")).toThrow(/outside/);
    expect(() => resolveInside(root, "a\0b")).toThrow(/Bad path/);
  });

  it("refuses a path through a link that leaves the root, and a link itself", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(tmp, "elsewhere"));
    fs.symlinkSync(path.join(tmp, "elsewhere"), path.join(root, "out"));
    expect(() => resolveInside(root, "out/file.txt")).toThrow(/outside/);
    put("root/real.txt", "x");
    fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "alias.txt"));
    expect(() => resolveInside(root, "alias.txt")).toThrow(/is a link/);
  });
});

describe("loadRunnerConfig", () => {
  it("is empty when the skill has no runner config", () => {
    fs.mkdirSync(path.join(tmp, "skill"));
    expect(loadRunnerConfig(path.join(tmp, "skill"))).toEqual({ preload: [], acts: {}, afterAct: [] });
  });

  it("reads a config from the skill folder or a file given with the run", () => {
    put("skill/SKILL.md", "# Skill");
    put("skill/references/act-00.md", "# Act 0");
    const config = { preload: ["SKILL.md"], acts: { "0": "references/act-00.md" }, afterAct: ["run-manifest.json"], resume: { file: "run-manifest.json", key: "resumePointer" } };
    put("skill/roz-runner.json", JSON.stringify(config));
    expect(loadRunnerConfig(path.join(tmp, "skill"))).toEqual(config);
    const outside = put("configs/other.json", JSON.stringify({ preload: ["SKILL.md"] }));
    expect(loadRunnerConfig(path.join(tmp, "skill"), outside)).toEqual({ preload: ["SKILL.md"], acts: {}, afterAct: [] });
  });

  it("refuses a missing given file, bad shapes, and files that aren't in the skill folder", () => {
    put("skill/SKILL.md", "# Skill");
    const skill = path.join(tmp, "skill");
    expect(() => loadRunnerConfig(skill, path.join(tmp, "nope.json"))).toThrow(/Can't read the runner config/);
    const cfg = (c: unknown) => put("c.json", JSON.stringify(c));
    expect(() => loadRunnerConfig(skill, cfg({ preload: "SKILL.md" }))).toThrow(/preload must be a list/);
    expect(() => loadRunnerConfig(skill, cfg({ acts: { "0": 3 } }))).toThrow(/acts must map/);
    expect(() => loadRunnerConfig(skill, cfg({ resume: { file: "m.json" } }))).toThrow(/resume needs/);
    expect(() => loadRunnerConfig(skill, cfg({ preload: ["../secret.md"] }))).toThrow(/outside/);
    expect(() => loadRunnerConfig(skill, cfg({ acts: { "0": "references/missing.md" } }))).toThrow(/isn't a file in the skill folder/);
    put("bad.json", "{");
    expect(() => loadRunnerConfig(skill, path.join(tmp, "bad.json"))).toThrow(/Can't read/);
    expect(() => loadRunnerConfig(skill, cfg({ orgInputs: { ORG_ALIAS: "password" } }))).toThrow(/orgInputs must map input keys to alias, username, instanceUrl/);
    expect(() => loadRunnerConfig(skill, cfg({ orgInputs: ["alias"] }))).toThrow(/orgInputs must map/);
  });

  it("keeps the org inputs a config names, and drops an empty list of them", () => {
    put("skill/SKILL.md", "# Skill");
    const skill = path.join(tmp, "skill");
    const orgInputs = { ORG_ALIAS: "alias", ORG_URL: "instanceUrl", ORG_USER: "username" };
    expect(loadRunnerConfig(skill, put("c.json", JSON.stringify({ orgInputs }))).orgInputs).toEqual(orgInputs);
    expect(loadRunnerConfig(skill, put("d.json", JSON.stringify({ orgInputs: {} })))).not.toHaveProperty("orgInputs");
  });
});

describe("org inputs", () => {
  const org = { username: "admin@example.com", alias: "ref", instanceUrl: "https://example.my.salesforce.com" };
  const map = { ORG_ALIAS: "alias", ORG_URL: "instanceUrl", ORG_USER: "username" } as const;

  it("takes each input from the run's org, the username standing in for a missing alias", () => {
    expect(orgInputValues(map, org)).toEqual({ ORG_ALIAS: "ref", ORG_URL: "https://example.my.salesforce.com", ORG_USER: "admin@example.com" });
    expect(orgInputValues(map, { username: "admin@example.com" })).toEqual({ ORG_ALIAS: "admin@example.com", ORG_USER: "admin@example.com" });
  });

  it("finds pre-filled answers that name another org, and nothing else", () => {
    const values = orgInputValues(map, org);
    expect(orgInputConflicts(put("a.json", JSON.stringify({ ORG_ALIAS: "ref", PFX: "AB" })), values)).toEqual([]);
    expect(orgInputConflicts(put("b.json", JSON.stringify({ ORG_ALIAS: null, ORG_URL: "https://other.my.salesforce.com" })), values)).toEqual([
      'ORG_URL is "https://other.my.salesforce.com" there, but this run is on https://example.my.salesforce.com',
    ]);
    expect(orgInputConflicts(put("c.json", "[1, 2]"), values)).toEqual([]);
    expect(() => orgInputConflicts(put("d.json", "not json"), values)).toThrow();
  });

  it("writes the org's values into the inputs file, keeping the other answers", () => {
    const work = path.join(tmp, "work");
    const file = path.join(work, INPUTS_FILE);
    expect(fillOrgInputs(work, { ORG_ALIAS: "ref" })).toBe(file);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ ORG_ALIAS: "ref" });
    fs.writeFileSync(file, JSON.stringify({ ORG_ALIAS: "old", PFX: "AB" }));
    fillOrgInputs(work, { ORG_ALIAS: "ref", ORG_URL: "https://example.my.salesforce.com" });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ ORG_ALIAS: "ref", PFX: "AB", ORG_URL: "https://example.my.salesforce.com" });
    const before = fs.statSync(file).mtimeMs;
    const text = fs.readFileSync(file, "utf-8");
    fillOrgInputs(work, { ORG_ALIAS: "ref" });
    expect(fs.readFileSync(file, "utf-8")).toBe(text);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    fs.writeFileSync(file, "[]");
    expect(() => fillOrgInputs(work, { ORG_ALIAS: "ref" })).toThrow(/isn't a JSON object/);
  });
});

describe("run folders", () => {
  it("numbers run folders one past the highest, ignoring other names", () => {
    const work = path.join(tmp, "work");
    expect(listRunFolders(work)).toEqual([]);
    expect(makeRunFolder(work).name).toBe("run-01");
    fs.mkdirSync(path.join(work, "runs", "run-09"));
    fs.mkdirSync(path.join(work, "runs", "run-x"));
    fs.mkdirSync(path.join(work, "runs", "run-5"));
    fs.mkdirSync(path.join(work, "runs", "inputs"));
    put("work/runs/run-50", "a file, not a folder");
    const next = makeRunFolder(work);
    expect(next).toEqual({ name: "run-10", dir: path.join(work, "runs", "run-10") });
    expect(fs.readdirSync(next.dir)).toEqual(["artifacts"]);
    expect(listRunFolders(work).map((f) => f.name)).toEqual(["run-01", "run-09", "run-10"]);
    fs.mkdirSync(path.join(work, "runs", "run-99"));
    expect(makeRunFolder(work).name).toBe("run-100");
  });

  it("puts pre-filled answers in place once, and refuses different ones", () => {
    const work = path.join(tmp, "work");
    const a = put("a.json", '{"PFX":"AB"}\n');
    expect(placeInputs(work, a)).toBe(path.join(work, INPUTS_FILE));
    expect(fs.readFileSync(path.join(work, INPUTS_FILE), "utf-8")).toBe('{"PFX":"AB"}\n');
    expect(placeInputs(work, a)).toBe(path.join(work, INPUTS_FILE));
    const b = put("b.json", '{"PFX":"CD"}');
    expect(() => placeInputs(work, b)).toThrow(/already holds different answers/);
    expect(() => placeInputs(path.join(tmp, "w2"), put("c.json", "not json"))).toThrow();
    expect(fs.existsSync(path.join(tmp, "w2", INPUTS_FILE))).toBe(false);
  });
});

describe("reading files", () => {
  it("reads whole files, or parts with a note on how to read on", () => {
    const file = put("f.md", ["one", "two", "three", "four"].join("\n"));
    expect(readLines(file)).toBe("one\ntwo\nthree\nfour");
    expect(readLines(file, 2, 2)).toBe("two\nthree\n(Lines 2–3 of 4. Read on with offset 4.)");
    expect(readLines(file, 4)).toBe("four\n(Lines 4–4 of 4.)");
    expect(readLines(file, 9)).toBe("(The file has 4 lines.)");
    expect(() => readLines(tmp)).toThrow(/folder/);
  });

  it("stops at the character limit", () => {
    const line = "x".repeat(1000);
    const file = put("big.md", Array.from({ length: 100 }, () => line).join("\n"));
    const out = readLines(file);
    expect(out.length).toBeLessThan(MAX_READ_CHARS + 100);
    expect(out).toMatch(/\(Lines 1–\d+ of 100\. Read on with offset \d+\.\)$/);
    const long = put("long.md", "y".repeat(MAX_READ_CHARS + 10));
    expect(readLines(long)).toMatch(/only its start is shown/);
  });

  it("lists a folder", () => {
    put("d/a.json", "{}");
    fs.mkdirSync(path.join(tmp, "d", "sub"));
    expect(listFolder(path.join(tmp, "d"))).toBe("a.json (2 bytes)\nsub/");
    fs.mkdirSync(path.join(tmp, "empty"));
    expect(listFolder(path.join(tmp, "empty"))).toBe("(empty)");
    expect(() => listFolder(path.join(tmp, "d", "a.json"))).toThrow(/file/);
  });

  it("finds lines in text files, skipping links and hidden files", () => {
    put("s/SKILL.md", "Step 7.18 reads discovery\nnothing");
    put("s/references/a.md", "STEP 0.1 starts\nstep (x");
    put("s/.git/HEAD", "step in git");
    put("s/image.png", "step in binary");
    fs.symlinkSync(path.join(tmp, "s", "SKILL.md"), path.join(tmp, "s", "link.md"));
    const root = path.join(tmp, "s");
    expect(findInFiles(root, root, "step \\d")).toBe("SKILL.md:1: Step 7.18 reads discovery\nreferences/a.md:1: STEP 0.1 starts");
    expect(findInFiles(root, root, "step (x")).toBe("references/a.md:2: step (x");
    expect(findInFiles(root, path.join(root, "references"), "7.18")).toBe("No matches.");
    expect(findInFiles(root, root, "step", 1)).toBe("SKILL.md:1: Step 7.18 reads discovery\n(2 more matches; narrow the search.)");
  });
});

describe("writing files", () => {
  it("writes, appends and makes folders", () => {
    const root = path.join(tmp, "run");
    fs.mkdirSync(root);
    writeInside(root, "artifacts/x/a.jsonl", '{"a":1}\n');
    writeInside(root, "artifacts/x/a.jsonl", '{"b":2}\n', "append");
    expect(fs.readFileSync(path.join(root, "artifacts/x/a.jsonl"), "utf-8")).toBe('{"a":1}\n{"b":2}\n');
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0xff]);
    writeInside(root, "raw.json", bytes);
    expect(fs.readFileSync(path.join(root, "raw.json")).equals(bytes)).toBe(true);
  });

  it("refuses folders, oversize content, escapes and anything that looks like a login token", () => {
    const root = path.join(tmp, "run");
    fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });
    expect(() => writeInside(root, "artifacts", "x")).toThrow(/is a folder/);
    expect(() => writeInside(root, "big.txt", "z".repeat(MAX_WRITE_BYTES + 1))).toThrow(/split it/);
    expect(() => writeInside(root, "../x.txt", "x")).toThrow(/outside/);
    const fakeSession = `00D${"A".repeat(12)}!${"b".repeat(30)}`;
    expect(() => writeInside(root, "a.txt", `token ${fakeSession}`)).toThrow(/login token/);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(false);
  });

  it("keeps data files parseable: whole JSON files, one JSON value per .jsonl line", () => {
    expect(dataFileContent("runs/run-01/run-manifest.json", '{"acts":[]}', "replace")).toBe('{"acts":[]}');
    expect(() => dataFileContent("runs/run-01/run-manifest.json", '{"acts":[', "replace")).toThrow(/run-manifest\.json isn't valid JSON .*Nothing was written/);
    expect(() => dataFileContent("runs/run-01/run-manifest.json", '{"note":"x"}', "append")).toThrow(/Write the whole file/);
    expect(dataFileContent("runs/run-01/run-learnings.jsonl", '{"a":1}\n{"b":2}', "append")).toBe('{"a":1}\n{"b":2}\n');
    expect(dataFileContent("runs/run-01/run-learnings.jsonl", "", "append")).toBe("");
    expect(() => dataFileContent("runs/run-01/run-learnings.jsonl", '{"a":1}\nnot json\n', "append")).toThrow(/Line 2 .*isn't valid JSON/);
    expect(dataFileContent("runs/run-01/act-0-summary.md", "# Act 0 {", "replace")).toBe("# Act 0 {");
  });

  it("tells tokens from ordinary run data", () => {
    expect(looksLikeSecret(`Authorization: Bearer ${"c".repeat(40)}`)).toBe(true);
    expect(looksLikeSecret('{"access_token": "abc"}')).toBe(true);
    expect(looksLikeSecret('{"orgId":"00D000000000001","CurrencyIsoCode":"EUR"}')).toBe(false);
    expect(looksLikeSecret("Step 0.4 read Organization: OK")).toBe(false);
  });
});
