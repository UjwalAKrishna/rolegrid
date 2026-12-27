import assert from "node:assert/strict";
import { test } from "node:test";
import { Comparer } from "../src/compare.ts";

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const html = (text: string) => Buffer.from(text);

test("learns which JSON values change, wherever they are", () => {
  const answer = (id: string, at: string, seen: number[]) =>
    json({
      requestId: id,
      at,
      items: seen.map((n) => ({ n, name: `item ${n}`, viewedAt: at + n })),
    });
  const comparer = new Comparer(
    answer("a", "10:00", [1, 2, 3]),
    answer("b", "10:01", [3, 1, 2]),
    [],
  );
  assert.deepEqual(comparer.learned, [
    "$.at",
    "$.items[*].viewedAt",
    "$.requestId",
  ]);
  assert.ok(comparer.comparable);
  assert.ok(comparer.compare(answer("c", "10:02", [2, 3, 1])).same);
  const other = comparer.compare(answer("c", "10:02", [2, 3, 4]));
  assert.ok(!other.same);
  assert.deepEqual(other.differences, ["$.items[*].n", "$.items[*].name"]);
});

test("ids that stay the same are compared", () => {
  const order = (id: number) => json({ id, total: 5 });
  const comparer = new Comparer(order(101), order(101), []);
  assert.deepEqual(comparer.learned, []);
  assert.deepEqual(comparer.compare(order(201)).differences, ["$.id"]);
});

test("ids too large for a number are not rounded together", () => {
  const order = (id: string) => html(`{"id":${id},"total":5}`);
  const comparer = new Comparer(
    order("9007199254740993"),
    order("9007199254740993"),
    [],
  );
  assert.ok(!comparer.compare(order("9007199254740992")).same);
});

test("ignores order, but not missing or repeated elements", () => {
  const comparer = new Comparer(json([1, 2, [3, 4]]), json([[4, 3], 2, 1]), []);
  assert.deepEqual(comparer.learned, []);
  assert.ok(comparer.compare(json([2, [4, 3], 1])).same);
  assert.ok(!comparer.compare(json([1, 2])).same);
  assert.ok(!comparer.compare(json([1, 2, [3, 4], 1])).same);
  assert.ok(!comparer.compare(json([1, 1, [3, 4]])).same);
});

test("reports keys that only one side has", () => {
  const comparer = new Comparer(
    json({ a: 1, "odd key": 2 }),
    json({ a: 1, "odd key": 2 }),
    [],
  );
  assert.deepEqual(comparer.compare(json({ a: 1, b: 3 })).differences, [
    '$["odd key"]',
    "$.b",
  ]);
});

test("ignores the paths the user names", () => {
  const comparer = new Comparer(
    json({ a: 1, csrf: "x" }),
    json({ a: 1, csrf: "x" }),
    ["$.csrf"],
  );
  assert.ok(comparer.compare(json({ a: 1, csrf: "y" })).same);
});

test("says when nothing stable is left to compare", () => {
  const random = new Comparer(json({ id: 1 }), json({ id: 2 }), []);
  assert.ok(!random.comparable);
  assert.ok(
    !new Comparer(json({ list: [] }), json({ list: [] }), []).comparable,
  );
  assert.ok(!new Comparer(json(1), json(2), []).compare(json(1)).same);
  const empty = new Comparer(html(""), html(""), []);
  assert.deepEqual(empty.compare(html("")), {
    same: true,
    comparable: false,
    differences: [],
  });
  assert.ok(!empty.compare(html("x")).same);
  const growing = new Comparer(html("<p>a</p>"), html("<p>a</p><p>b</p>"), []);
  assert.ok(!growing.comparable);
  assert.ok(!growing.compare(html("<p>a</p>")).same);
});

test("learns the changing parts of HTML", () => {
  const page = (token: string, name: string) =>
    html(`<h1>Hi</h1>\n<p>${name}</p><input value="${token}">`);
  const comparer = new Comparer(page("a", "alice"), page("b", "alice"), []);
  assert.deepEqual(comparer.learned, ["1 changing parts of the text"]);
  assert.ok(comparer.compare(page("c", "alice")).same);
  assert.ok(!comparer.compare(page("a", "bob")).same);
  assert.ok(!comparer.compare(html("<h1>Hi</h1>")).same);
  assert.ok(!comparer.compare(json({ a: 1 })).same);
});

test("compares binary files byte by byte", () => {
  const file = Buffer.from([0xff, 0xd8, 1]);
  const comparer = new Comparer(file, file, []);
  assert.ok(comparer.compare(file).same);
  assert.ok(!comparer.compare(Buffer.from([0xff, 0xd8, 2])).same);
  assert.ok(!new Comparer(file, Buffer.from([0xff, 0]), []).comparable);
});

test("survives deeply nested and long input", () => {
  const deep = html("[".repeat(50_000) + "]".repeat(50_000));
  assert.ok(new Comparer(deep, deep, []).compare(deep).same);
  const rows = (offset: number) =>
    json(
      Array.from({ length: 5000 }, (_, n) => ({
        n,
        at: n + offset,
        tags: [n, n + 1],
      })),
    );
  const started = performance.now();
  const comparer = new Comparer(rows(1), rows(2), []);
  assert.ok(comparer.compare(rows(3)).same);
  assert.ok(performance.now() - started < 5000);
});
