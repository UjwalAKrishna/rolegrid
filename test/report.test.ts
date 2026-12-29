import assert from "node:assert/strict";
import { test } from "node:test";
import { renderDiff, renderGrid } from "../src/grid.ts";
import { renderHtml } from "../src/html.ts";
import type { Cell, Run } from "../src/replay.ts";
import { diffRuns } from "../src/runs.ts";

const plain = (_: string, value: string) => value;
const cell = (extra: Partial<Cell> = {}): Cell => ({
  status: 404,
  outcome: "denied",
  expected: "deny",
  verdict: "pass",
  bytes: 1,
  ms: 1,
  note: null,
  differences: [],
  ...extra,
});
const leak = cell({ status: 200, outcome: "same", verdict: "fail" });
const run = (bob: Cell, extra: Partial<Run> = {}, id = "1"): Run => ({
  format: 1,
  version: "1.0.0",
  engagement: "<script>alert(1)</script>",
  startedAt: "2026-12-28T10:00:00.000Z",
  finishedAt: "2026-12-28T10:00:01.000Z",
  accounts: ["alice", "bob"],
  sent: 4,
  skippedWrites: 0,
  warnings: [],
  rows: [
    {
      id,
      as: "alice",
      method: "GET",
      url: "https://app.example.com/a?q=%22%3E%3Cimg%3E&x='<b>",
      ignored: ['$["<i>"]'],
      cells: {
        alice: cell({ status: 200, outcome: "baseline", expected: "allow" }),
        bob,
      },
    },
  ],
  ...extra,
});

test("the report escapes everything and allows no script", () => {
  const html = renderHtml(
    run({ ...leak, differences: ["$.<u>"] }, { warnings: ["<s>"] }),
  );
  assert.ok(
    !/<script|<img|<b>|<i>|<u>|<s>/.test(
      html.replaceAll("<b>1</b>", "").replaceAll("<b>0</b>", ""),
    ),
  );
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /default-src 'none'; style-src 'sha256-/);
  assert.match(
    html,
    /bob got the same content as alice \(200\), expected: denied/,
  );
});

test("the grid removes control codes and keeps to the width", () => {
  const result = run(leak);
  const row = result.rows[0];
  assert.ok(row);
  row.url = `https://app.example.com/${"long/".repeat(40)}end`;
  result.warnings = ["\u001b[2Jx"];
  const text = renderGrid(result, plain, 80);
  assert.ok(!text.includes("\u001b"));
  const grid = text.split("\n").slice(0, 2);
  assert.ok(
    grid.every((line) => line.length <= 80),
    grid.join("\n"),
  );
  assert.match(grid[1] ?? "", /\.\.\..*end.*! 200 same$/);
});

test("diff tells failures, fixes and other changes apart", () => {
  const kinds = (before: Run, after: Run) =>
    diffRuns(before, after).map(({ kind, account }) => `${account} ${kind}`);
  assert.deepEqual(
    kinds(run(cell()), run(cell({ ms: 9, bytes: 9, note: "x" }))),
    [],
  );
  assert.deepEqual(kinds(run(cell()), run(leak)), ["bob new failure"]);
  assert.deepEqual(kinds(run(leak), run(cell())), ["bob fixed"]);
  assert.deepEqual(kinds(run(cell()), run(cell({ status: 403 }))), [
    "bob changed",
  ]);
  assert.deepEqual(kinds(run(leak), run(cell({ verdict: "inconclusive" }))), [
    "bob changed",
  ]);
  assert.deepEqual(kinds(run(cell()), run(leak, {}, "2")), [
    "alice removed",
    "bob removed",
    "alice added",
    "bob new failure",
  ]);
  assert.equal(renderDiff([], plain), "No result changed.\n");
  const changed = diffRuns(
    run(cell()),
    run(cell({ expected: "allow", verdict: "fail" })),
  );
  assert.match(
    renderDiff(changed, plain),
    /bob: 404 denied -> 404 denied, expected deny -> allow/,
  );
});
