import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { parseRequests, type StoredRequest } from "../src/requests.ts";
import type { Answer } from "../src/send.ts";
import {
  classify,
  expectation,
  judge,
  type Observation,
} from "../src/verdict.ts";

const config = parseConfig({
  engagement: "TEST-1",
  hosts: ["app.example.com"],
  accounts: { alice: { headers: { A: "a" } }, bob: { headers: { A: "b" } } },
  expect: [
    { method: "delete", path: "/api/orders/*", allow: [] },
    { path: "/api/orders/*", allow: ["owner"] },
    { path: "/api/me", separate: ["users"] },
    { path: "/health", allow: ["*"] },
  ],
  denied: { body: ["Please sign in"], status: [418], location: ["/welcome"] },
});
const request = (method: string, path: string) =>
  parseRequests([
    { as: "alice", method, url: `https://app.example.com${path}` },
  ])[0] as StoredRequest;

test("the first matching rule decides, and whoever it leaves out is denied", () => {
  const who = (method: string, path: string) =>
    ["alice", "bob", "anonymous"].map((name) =>
      expectation(config.expect, request(method, path), name),
    );
  assert.deepEqual(who("GET", "/api/orders/1"), ["allow", "deny", "deny"]);
  assert.deepEqual(who("DELETE", "/api/orders/1"), ["deny", "deny", "deny"]);
  assert.deepEqual(who("GET", "/api/me"), ["separate", "separate", "deny"]);
  assert.deepEqual(who("GET", "/health"), ["allow", "allow", "allow"]);
  assert.deepEqual(who("GET", "/other"), [null, null, null]);
});

test("reads refusals from the status, the target of a redirect or the text", () => {
  const url = new URL("https://app.example.com/a");
  const kind = (status: number, location: string | null = null, body = "") =>
    classify(
      {
        status,
        location,
        body: Buffer.from(body),
        headers: {},
        truncated: false,
        ms: 1,
      } satisfies Answer,
      url,
      config.denied,
    );
  assert.equal(kind(200), "success");
  assert.equal(kind(200, null, "<h1>Please sign in</h1>"), "denied");
  for (const status of [400, 401, 403, 404, 418])
    assert.equal(kind(status), "denied");
  for (const status of [408, 429, 500, 503, 304])
    assert.equal(kind(status), "error");
  assert.equal(kind(302, "/login?next=/a"), "denied");
  assert.equal(kind(302, "https://sso.example.com/auth"), "denied");
  assert.equal(kind(302, "/welcome"), "denied");
  assert.equal(kind(302, "/authors/1"), "redirect");
});

test("only a conclusive answer passes", () => {
  const seen = (
    outcome: Observation["outcome"],
    extra: Partial<Observation> = {},
  ): Observation => ({
    outcome,
    baselineWorked: true,
    comparable: true,
    ...extra,
  });
  assert.equal(judge("deny", seen("denied")), "pass");
  assert.equal(judge("deny", seen("same")), "fail");
  assert.equal(judge("deny", seen("different")), "fail");
  assert.equal(judge("deny", seen("accepted")), "fail");
  assert.equal(judge("deny", seen("baseline")), "fail");
  assert.equal(
    judge("deny", seen("denied", { baselineWorked: false })),
    "inconclusive",
  );
  assert.equal(judge("deny", seen("error")), "inconclusive");
  assert.equal(judge("allow", seen("denied")), "fail");
  assert.equal(judge("allow", seen("different")), "pass");
  assert.equal(judge("separate", seen("same")), "fail");
  assert.equal(judge("separate", seen("different")), "pass");
  assert.equal(
    judge("separate", seen("same", { comparable: false })),
    "inconclusive",
  );
  assert.equal(
    judge("separate", seen("different", { comparable: false })),
    "inconclusive",
  );
  assert.equal(judge("separate", seen("accepted")), "inconclusive");
  assert.equal(judge("separate", seen("baseline")), "pass");
  assert.equal(judge(null, seen("same")), "unmarked");
  assert.equal(judge(null, seen("error")), "inconclusive");
});
