import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, pathPattern, resolveCredentials } from "../src/config.ts";
import { hostAllowed, parseHostRule } from "../src/hosts.ts";

const base = {
  engagement: "TEST-1",
  hosts: ["app.example.com"],
  accounts: { alice: { headers: { Authorization: "Bearer ${ALICE}" } } },
};

test("accepts a minimal configuration with safe defaults", () => {
  const config = parseConfig(base);
  assert.equal(config.requestsPerSecond, 10);
  assert.deepEqual(config.expect, []);
  assert.deepEqual(config.invalidCertificates, []);
});

test("rejects configurations that are incomplete or mistyped", () => {
  const alice = base.accounts.alice;
  const cases: [object, RegExp][] = [
    [{ ...base, engagement: " " }, /engagement/],
    [{ ...base, hosts: [] }, /"hosts" must list/],
    [{ ...base, hosts: undefined }, /"hosts" must list/],
    [{ ...base, hosts: ["*"] }, /hosts\[0\]/],
    [{ ...base, hosts: ["*.com"] }, /hosts\[0\]/],
    [{ ...base, hosts: ["https://app.example.com"] }, /hosts\[0\]/],
    [{ ...base, hosts: ["app.example.com/api"] }, /hosts\[0\]/],
    [{ ...base, host: ["x"] }, /unknown key "host"/],
    [{ ...base, accounts: {} }, /at least one account/],
    [{ ...base, accounts: { anonymous: alice } }, /anonymous/],
    [{ ...base, accounts: { owner: alice } }, /"owner"/],
    [{ ...base, accounts: { alice: {} } }, /needs "headers" or "cookies"/],
    [
      { ...base, accounts: { alice: { headers: { A: "x\r\nB: y" } } } },
      /one line/,
    ],
    [
      {
        ...base,
        accounts: {
          alice: { headers: { Cookie: "a=1" }, cookies: { b: "2" } },
        },
      },
      /cookies twice/,
    ],
    [
      {
        ...base,
        accounts: {
          alice: { ...alice, check: { url: "https://other.example.net/me" } },
        },
      },
      /not in "hosts"/,
    ],
    [{ ...base, expect: [{ path: "/x", allow: ["bob"] }] }, /names "bob"/],
    [{ ...base, expect: [{ path: "/x" }] }, /needs "allow" or "separate"/],
    [{ ...base, expect: [{ path: "x", allow: [] }] }, /start with/],
    [{ ...base, ignore: ["requestId"] }, /JSON path/],
    [{ ...base, requestsPerSecond: 0 }, /above 0/],
  ];
  for (const [value, expected] of cases) {
    assert.throws(() => parseConfig(value), expected, JSON.stringify(value));
  }
});

test("matches hosts exactly, by port and by subdomain", () => {
  const allowed = (rule: string, url: string) =>
    hostAllowed([parseHostRule(rule, "hosts[0]")], new URL(url));
  assert.ok(allowed("app.example.com", "https://app.example.com/"));
  assert.ok(allowed("app.example.com", "http://APP.example.com:80/"));
  assert.ok(!allowed("app.example.com", "https://app.example.com:8443/"));
  assert.ok(!allowed("app.example.com", "https://app.example.com.evil.test/"));
  assert.ok(!allowed("app.example.com", "https://x@evil.test/app.example.com"));
  assert.ok(!allowed("app.example.com", "ftp://app.example.com/"));
  assert.ok(allowed("localhost:18700", "http://localhost:18700/a"));
  assert.ok(!allowed("localhost:18700", "http://localhost/a"));
  assert.ok(allowed("app.example.com:80", "http://app.example.com/"));
  assert.ok(!allowed("app.example.com:80", "https://app.example.com/"));
  assert.ok(allowed("*.example.com", "https://a.b.example.com/"));
  assert.ok(!allowed("*.example.com", "https://example.com/"));
  assert.ok(!allowed("*.example.com", "https://badexample.com/"));
  assert.ok(allowed("[::1]:18700", "http://[::1]:18700/"));
});

test("path patterns match whole paths", () => {
  assert.ok(pathPattern("/api/*").test("/api/1"));
  assert.ok(!pathPattern("/api/*").test("/api/1/2"));
  assert.ok(pathPattern("/api/**").test("/api"));
  assert.ok(pathPattern("/api/**").test("/api/1/2"));
  assert.ok(!pathPattern("/api/**").test("/apis"));
  assert.ok(!pathPattern("/a.b").test("/axb"));
  assert.ok(pathPattern("/**").test("/"));
});

test("fills credentials from the environment", () => {
  const { accounts } = parseConfig({
    ...base,
    accounts: {
      ...base.accounts,
      bob: { cookies: { sid: "${BOB}", tz: "utc" } },
    },
  });
  const [alice, bob] = resolveCredentials(accounts, { ALICE: "a", BOB: "b" });
  assert.deepEqual(alice?.headers, { Authorization: "Bearer a" });
  assert.deepEqual(bob?.headers, { Cookie: "sid=b; tz=utc" });
  assert.throws(
    () => resolveCredentials(accounts, { ALICE: "a" }),
    /variable BOB/,
  );
});

test("refuses two accounts with the same credentials", () => {
  const { accounts } = parseConfig({
    ...base,
    accounts: {
      ...base.accounts,
      bob: { headers: { authorization: "Bearer ${BOB}" } },
    },
  });
  assert.throws(
    () => resolveCredentials(accounts, { ALICE: "a", BOB: "a" }),
    /alice and bob have the same credentials/,
  );
});
