import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const cli = path.resolve(import.meta.dirname, "../../skills/statechart/scripts/statechart.ts");

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-acceptance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runFinding(dir: string, args: string[]) {
  const out = path.join(dir, "result");
  const result = spawnSync(process.execPath, [cli, ...args, "--out", out], {
    cwd: dir, encoding: "utf8", timeout: 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 1, result.stderr || result.stdout);
  return (file: string) => fs.readFileSync(path.join(out, file), "utf8");
}

test("Lean 4.34.1 identifies the direct sorry and unfinished helper in WithSorry", (t) => {
  const dir = scratch(t);
  const fixture = path.join(import.meta.dirname, "test/lean-corpus/WithSorry");
  fs.copyFileSync(path.join(fixture, "WithSorry.lean"), path.join(dir, "WithSorry.lean"));
  const read = runFinding(dir, ["WithSorry.lean", "WithSorry.main"]);
  assert.equal(JSON.parse(read("facts.json")).target, "WithSorry.main");
  for (const file of ["lemmas.mmd", "proof.mmd", "report.md"]) {
    assert.equal(read(file), fs.readFileSync(path.join(fixture, file), "utf8"), file);
  }
});

test("TLC marks the destination and reports the one-step Grow violation of Small", (t) => {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, "Counter.tla"), [
    "---- MODULE Counter ----", "EXTENDS Naturals", "VARIABLE x",
    "Init == x = 0", "Grow == x < 1 /\\ x' = x + 1", "Next == Grow",
    "Spec == Init /\\ [][Next]_x", "Small == x = 0", "====", "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "Counter.cfg"), "SPECIFICATION Spec\nINVARIANT Small\nCHECK_DEADLOCK FALSE\n");
  const read = runFinding(dir, ["Counter.tla"]);
  assert.match(read("report.md"), /## Small breaks\nThe shortest path has 1 step:\n0\. 0\n1\. Grow: 1\b/);
  const chart = read("chart.mmd");
  const grow = chart.match(/^  s\d+ --> (s\d+): Grow$/m);
  assert.ok(grow, chart);
  assert.ok(chart.split("\n").includes(`  class ${grow[1]} breaks`), chart);
});
