import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseFacts } from "../../../skills/statechart/scripts/lean/frontends/facts.ts";
import { compileLean } from "../../../skills/statechart/scripts/lean/pipeline.ts";
import { extractFacts } from "../../../skills/statechart/scripts/lean/run.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, "lean-corpus");
const entryTs = path.join(here, "../../../skills/statechart/scripts/statechart.ts");
const launcher = path.join(here, "../../../skills/statechart/scripts/statechart");
const read = (file: string) => fs.readFileSync(file, "utf8");

function runCli(input: {
  args: string[];
  env?: NodeJS.ProcessEnv;
  command?: string[];
  cwd?: string;
}) {
  const [file, ...prefix] = input.command ?? [process.execPath, entryTs];
  return spawnSync(file, [...prefix, ...input.args], {
    encoding: "utf8",
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
  });
}

for (const name of fs.readdirSync(corpus).sort()) {
  const dir = path.join(corpus, name);
  if (!fs.statSync(dir).isDirectory()) continue;

  test(`saved Lean facts for ${name} reproduce the report, charts, and exit code`, () => {
    const facts = parseFacts(read(path.join(dir, "facts.json")));
    const compiled = compileLean(facts);
    assert.equal(compiled.exit, Number(read(path.join(dir, "expected.exit")).trim()));
    const expected = ["facts.json", "lemmas.mmd", "report.md"];
    if (fs.existsSync(path.join(dir, "proof.mmd"))) expected.push("proof.mmd");
    assert.deepEqual([...compiled.files.keys()].sort(), expected.sort());
    for (const file of expected) {
      assert.equal(compiled.files.get(file) + "\n", read(path.join(dir, file)), file);
    }
  });
}

test("POSIX launcher dispatches .lean files and writes default <short-name>-proof folder", { skip: !process.env.LEAN_SYSROOT }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-launcher-"));
  try {
    const leanPath = path.join(tmp, "Clean.lean");
    fs.copyFileSync(path.join(corpus, "Clean", "Clean.lean"), leanPath);
    const r = runCli({
      command: [launcher],
      args: [leanPath, "Clean.main"],
    });
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
    const defaultOut = path.join(tmp, "main-proof");
    assert.deepEqual(fs.readdirSync(defaultOut).sort(), [
      "facts.json",
      "lemmas.mmd",
      "proof.mmd",
      "report.md",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lean CLI rejects bad arguments, TLA-only flags, and unsupported lean-toolchain pins with exit 2", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-err-"));
  try {
    const leanPath = path.join(tmp, "Bad.lean");
    fs.writeFileSync(leanPath, "theorem t : True := trivial\n");

    const noThm = runCli({ args: [leanPath] });
    assert.equal(noThm.status, 2);
    assert.match(noThm.stderr, /Give FILE\.lean and THEOREM\.[\s\S]*Usage:/);

    const extraArg = runCli({ args: [leanPath, "a", "b"] });
    assert.equal(extraArg.status, 2);
    assert.match(extraArg.stderr, /Give FILE\.lean and THEOREM\./);

    const withConfig = runCli({ args: [leanPath, "t", "--config", "x.cfg"] });
    assert.equal(withConfig.status, 2);
    assert.match(withConfig.stderr, /--config applies only to TLA\+ specs\./);

    const missingView = runCli({ args: [leanPath, "t", "--view", path.join(tmp, "missing.mjs")] });
    assert.equal(missingView.status, 2);
    assert.match(missingView.stderr, /Cannot find the view file/);

    const tlaWithTactics = runCli({ args: [path.join(tmp, "Spec.tla"), "--tactics"] });
    assert.equal(tlaWithTactics.status, 2);
    assert.match(tlaWithTactics.stderr, /--tactics applies only to Lean files\./);

    const missing = runCli({ args: [path.join(tmp, "Nope.lean"), "t"] });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Cannot find Lean file/);

    fs.writeFileSync(path.join(tmp, "lean-toolchain"), "leanprover/lean4:v4.32.2\n");
    const badPin = runCli({ args: [leanPath, "t", "--out", path.join(tmp, "out")] });
    assert.equal(badPin.status, 2);
    assert.match(badPin.stderr, /Unsupported Lean toolchain v4\.32\.2/);
    assert.equal(fs.existsSync(path.join(tmp, "out")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Lean CLI requires its toolchain even when upstream test overrides are set", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-toolchain-"));
  try {
    const dir = path.join(corpus, "Clean");
    const out = path.join(tmp, "out");
    for (const override of [
      { STATECHART_LEAN_REPLAY: dir },
      { STATECHART_LEAN_EXTRACT_CMD: path.join(tmp, "missing.js") },
    ]) {
      const result = runCli({
        args: [path.join(dir, "Clean.lean"), "Clean.main", "--out", out],
        env: { ...override, LEAN_SYSROOT: tmp },
      });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /is missing bin\/lean or bin\/lake/);
      assert.equal(fs.existsSync(out), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lean CLI enforces --out safety for non-empty dir, existing file, and broken link", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-out-"));
  try {
    const leanPath = path.join(tmp, "Clean.lean");
    fs.writeFileSync(leanPath, "");

    const nonEmpty = path.join(tmp, "nonempty");
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "safe");
    const rNonEmpty = runCli({ args: [leanPath, "main", "--out", nonEmpty] });
    assert.equal(rNonEmpty.status, 2);
    assert.match(rNonEmpty.stderr, /is not empty\. It has keep\.txt\./);
    assert.equal(read(path.join(nonEmpty, "keep.txt")), "safe");

    const fileOut = path.join(tmp, "fileout");
    fs.writeFileSync(fileOut, "keep");
    const rFile = runCli({ args: [leanPath, "main", "--out", fileOut] });
    assert.equal(rFile.status, 2);
    assert.match(rFile.stderr, /cannot be the output folder/);

    const brokenLink = path.join(tmp, "broken");
    fs.symlinkSync(path.join(tmp, "missing-target"), brokenLink);
    const rLink = runCli({ args: [leanPath, "main", "--out", brokenLink] });
    assert.equal(rLink.status, 2);
    assert.match(rLink.stderr, /broken link/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function slowToolchain(dir: string, marker: string): string {
  const sysroot = path.join(dir, "sysroot");
  const bin = path.join(sysroot, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "lake"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const program = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'if (process.argv[2] === "--version") console.log("Lean (version 4.34.1)");',
    "else {",
    `  fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
    "  setInterval(() => {}, 1000);",
    "}",
  ];
  fs.writeFileSync(path.join(bin, "lean"), program.join("\n"), { mode: 0o755 });
  return sysroot;
}

for (const [sig, expectedCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(`lean CLI cleans up child group and writes nothing on ${sig} (exit ${expectedCode})`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-sig-"));
    try {
      const leanPath = path.join(tmp, "Slow.lean");
      fs.writeFileSync(leanPath, "theorem t : True := trivial\n");
      const marker = path.join(tmp, "started.pid");
      const out = path.join(tmp, "out");
      const child = spawn(process.execPath, [entryTs, leanPath, "t", "--out", out], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LEAN_SYSROOT: slowToolchain(tmp, marker) },
      });

      const stderrChunks: string[] = [];
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

      for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await sleep(50);
      assert.ok(fs.existsSync(marker), "extractor did not start in time");
      const childPid = Number(read(marker).trim());

      child.kill(sig);
      const [code] = await once(child, "exit");
      assert.equal(code, expectedCode);
      assert.match(stderrChunks.join(""), new RegExp(`${sig} stopped the check`));
      assert.equal(fs.existsSync(out), false);
      const leftovers = fs.readdirSync(tmp).filter((f) => f.includes(".statechart-"));
      assert.deepEqual(leftovers, []);

      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "extractor process survived signal cleanup");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("LEAN_SYSROOT rejects mismatched Lean versions before running Extract.lean", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-sysroot-"));
  try {
    const binDir = path.join(tmp, "fake-sysroot", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, "lean"),
      "#!/bin/sh\necho 'Lean (version 4.32.2, x86_64-unknown-linux-gnu, Release)'\n",
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(binDir, "lake"), "#!/bin/sh\necho 'Lake version 5.0.0'\n", {
      mode: 0o755,
    });
    const leanFile = path.join(tmp, "T.lean");
    fs.writeFileSync(leanFile, "theorem t : True := trivial\n");
    const r = runCli({
      args: [leanFile, "t", "--out", path.join(tmp, "out")],
      env: { LEAN_SYSROOT: path.join(tmp, "fake-sysroot") },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /is Lean v4\.32\.2, but statechart requires v4\.34\.1/);
    assert.equal(fs.existsSync(path.join(tmp, "out")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractFacts AbortSignal kills spawned child process", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-abort-"));
  const previousSysroot = process.env.LEAN_SYSROOT;
  try {
    const leanPath = path.join(tmp, "Slow.lean");
    fs.writeFileSync(leanPath, "theorem t : True := trivial\n");
    const marker = path.join(tmp, "pid");
    process.env.LEAN_SYSROOT = slowToolchain(tmp, marker);

    const ac = new AbortController();
    const pending = extractFacts({ file: leanPath, theorem: "t", signal: ac.signal });
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await sleep(50);
    assert.ok(fs.existsSync(marker), "child did not start");
    const pid = Number(read(marker).trim());
    ac.abort();
    await assert.rejects(pending);

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "aborted child survived");
  } finally {
    if (previousSysroot === undefined) delete process.env.LEAN_SYSROOT;
    else process.env.LEAN_SYSROOT = previousSysroot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lean CLI supports --tactics and --view and exits 2 when a view tries to hide sorry", { skip: !process.env.LEAN_SYSROOT }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-view-cli-"));
  try {
    const cleanLean = path.join(corpus, "Clean", "Clean.lean");
    const tacticsOut = path.join(tmp, "tactics");
    const rTactics = runCli({
      args: [cleanLean, "main", "--tactics", "--out", tacticsOut],
    });
    assert.equal(rTactics.stderr, "");
    assert.equal(rTactics.status, 0);
    assert.match(read(path.join(tacticsOut, "proof.mmd")), /induction n with/);

    const viewFile = path.join(tmp, "view.mjs");
    fs.writeFileSync(
      viewFile,
      [
        'export const title = { lemmas: "Doubling is always even", proof: "Proof by induction" };',
        'export const lemma = (info) => (info.shortName === "double_zero" ? null : { label: `Plain ${info.shortName}`, group: "Core facts" });',
        'export const branch = (info) => (info.isRoot ? "Every double is even" : { label: `Branch ${info.caseTag ?? info.id}` });',
        'export const caseLabel = (tag) => (tag === "zero" ? "Start at zero" : undefined);',
      ].join("\n"),
    );
    const viewOut = path.join(tmp, "viewed");
    const rView = runCli({
      args: [cleanLean, "main", "--view", viewFile, "--out", viewOut],
    });
    assert.equal(rView.stderr, "");
    assert.equal(rView.status, 0);
    const lemmasMmd = read(path.join(viewOut, "lemmas.mmd"));
    const proofMmd = read(path.join(viewOut, "proof.mmd"));
    assert.match(lemmasMmd, /title: "Doubling is always even"/);
    assert.match(lemmasMmd, /Core facts/);
    assert.match(lemmasMmd, /Plain main/);
    assert.doesNotMatch(lemmasMmd, /double_zero/);
    assert.match(proofMmd, /title: "Proof by induction"/);
    assert.match(proofMmd, /Every double is even/);
    assert.match(proofMmd, /Start at zero/);

    const badView = path.join(tmp, "bad-view.mjs");
    fs.writeFileSync(
      badView,
      'export const lemma = (info) => (info.shortName === "bad_helper" ? null : undefined);\n',
    );
    const badOut = path.join(tmp, "bad-out");
    const rBad = runCli({
      args: [
        path.join(corpus, "WithSorry", "WithSorry.lean"),
        "main",
        "--view",
        badView,
        "--out",
        badOut,
      ],
    });
    assert.equal(rBad.status, 2);
    assert.match(rBad.stderr, /tried to hide .*bad_helper.*unproven gap \(sorry\)/);
    assert.equal(fs.existsSync(badOut), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
