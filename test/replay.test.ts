import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { parseCapture } from "../src/capture.ts";
import { parseConfig, resolveCredentials } from "../src/config.ts";
import { type Run, replay } from "../src/replay.ts";
import {
  parseRequests,
  type StoredRequest,
  selectRequests,
} from "../src/requests.ts";
import { BODY_LIMIT, createSender } from "../src/send.ts";
import { example, startApp, startServer } from "./helpers.ts";

const run = (
  config: ReturnType<typeof parseConfig>,
  requests: StoredRequest[],
  allowWrites = false,
) =>
  replay({
    config,
    credentials: resolveCredentials(config.accounts, {}),
    requests,
    allowWrites,
    version: "0.0.0",
    send: createSender(config),
  });

/** "bob:same:fail" and so on for every cell of a row. */
function summary(result: Run, path: string): string[] {
  const row = result.rows.find((entry) => new URL(entry.url).pathname === path);
  return Object.entries(row?.cells ?? {}).map(
    ([name, cell]) => `${name}:${cell.outcome}:${cell.verdict}`,
  );
}

async function exampleRun(port: number, allowWrites = false) {
  const config = parseConfig(JSON.parse(await example("rolegrid.json", port)));
  const requests = [
    ...selectRequests(
      parseCapture(await example("alice.har", port)),
      "alice",
      config,
    ).requests,
    ...selectRequests(
      parseCapture(await example("carol.sh", port)),
      "carol",
      config,
    ).requests,
  ];
  return run(config, requests, allowWrites);
}

test("finds the deliberate mistakes in the example app", async () => {
  await startApp(18710);
  const result = await exampleRun(18710);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.skippedWrites, 1);
  assert.deepEqual(summary(result, "/settings"), [
    "alice:baseline:pass",
    "bob:different:pass",
    "carol:different:pass",
    "anonymous:denied:pass",
  ]);
  assert.deepEqual(summary(result, "/api/me"), [
    "alice:baseline:pass",
    "bob:different:pass",
    "carol:different:pass",
    "anonymous:denied:pass",
  ]);
  assert.deepEqual(summary(result, "/api/invoices"), [
    "alice:baseline:pass",
    "bob:same:fail",
    "carol:same:pass",
    "anonymous:denied:pass",
  ]);
  assert.deepEqual(summary(result, "/api/invoices/101"), [
    "alice:baseline:pass",
    "bob:same:fail",
    "carol:same:pass",
    "anonymous:denied:pass",
  ]);
  assert.deepEqual(summary(result, "/api/projects/7"), [
    "alice:baseline:pass",
    "bob:denied:pass",
    "carol:same:pass",
    "anonymous:denied:pass",
  ]);
  assert.deepEqual(summary(result, "/api/reports/revenue"), [
    "alice:baseline:pass",
    "bob:same:fail",
    "carol:same:pass",
    "anonymous:same:fail",
  ]);
  assert.deepEqual(summary(result, "/api/admin/users"), [
    "alice:same:fail",
    "bob:different:fail",
    "carol:baseline:pass",
    "anonymous:denied:pass",
  ]);
  const text = JSON.stringify(result);
  assert.ok(
    !text.includes("demo-") && !text.includes("Northwind"),
    "no credentials or content in a run",
  );
});

test("passes when the mistakes are fixed", async () => {
  await startApp(18711, true);
  const result = await exampleRun(18711);
  const verdicts = result.rows.flatMap((row) =>
    Object.values(row.cells).map((cell) => cell.verdict),
  );
  assert.deepEqual([...new Set(verdicts)], ["pass"]);
});

test("replays writes only when asked, the owner last", async () => {
  await startApp(18712);
  const broken = await exampleRun(18712, true);
  // carol may delete; bob's attempt then finds nothing, which must not look like a refusal.
  assert.deepEqual(summary(broken, "/api/invoices/102"), [
    "alice:denied:inconclusive",
    "bob:denied:inconclusive",
    "carol:accepted:pass",
    "anonymous:denied:pass",
  ]);
});

const account = (token: string) => ({ headers: { Authorization: token } });
const scripted = (port: number, extra: object = {}) =>
  parseConfig({
    engagement: "TEST-1",
    hosts: [`localhost:${port}`],
    accounts: { alice: account("a"), bob: account("b") },
    expect: [{ path: "/**", allow: ["owner"] }],
    requestsPerSecond: 1000,
    ...extra,
  });
const requestsTo = (port: number, ...paths: string[]) =>
  parseRequests(
    paths.map((path) => ({
      as: "alice",
      method: "GET",
      url: `http://localhost:${port}${path}`,
    })),
  );

test("answers that prove nothing are inconclusive", async () => {
  let views = 0;
  await startServer(18713, (request, response) => {
    const who = request.headers.authorization;
    const reply = (status: number, body = "", headers = {}) =>
      response.writeHead(status, headers).end(body);
    switch (request.url) {
      case "/stale":
        return reply(401);
      case "/crash":
        return reply(who === "a" ? 200 : 500, "x");
      case "/limited":
        return reply(who === "a" ? 200 : 429, "x");
      case "/cut":
        return who === "a" ? reply(200, "x") : request.socket.destroy();
      case "/once":
        return reply(views++ === 0 ? 200 : 403, "x");
      case "/login-wall":
        return who === "a"
          ? reply(200, "secret")
          : reply(302, "", { Location: "/start" });
      case "/large":
        return reply(200, "x".repeat(BODY_LIMIT + 1));
      default:
        return reply(200, "open");
    }
  });
  const result = await run(
    scripted(18713),
    requestsTo(
      18713,
      "/stale",
      "/crash",
      "/limited",
      "/cut",
      "/once",
      "/login-wall",
      "/large",
      "/open",
    ),
  );
  const verdicts = (path: string) => summary(result, path).slice(0, 2);
  assert.deepEqual(verdicts("/stale"), [
    "alice:denied:inconclusive",
    "bob:denied:inconclusive",
  ]);
  assert.deepEqual(verdicts("/crash"), [
    "alice:baseline:pass",
    "bob:error:inconclusive",
  ]);
  assert.deepEqual(verdicts("/limited"), [
    "alice:baseline:pass",
    "bob:error:inconclusive",
  ]);
  assert.deepEqual(verdicts("/cut"), [
    "alice:baseline:pass",
    "bob:error:inconclusive",
  ]);
  assert.deepEqual(verdicts("/once"), [
    "alice:denied:inconclusive",
    "bob:denied:inconclusive",
  ]);
  assert.deepEqual(verdicts("/login-wall"), [
    "alice:baseline:pass",
    "bob:denied:pass",
  ]);
  assert.deepEqual(verdicts("/large"), [
    "alice:baseline:pass",
    "bob:different:fail",
  ]);
  assert.deepEqual(verdicts("/open"), ["alice:baseline:pass", "bob:same:fail"]);
});

test("an account that never gets anything does not pass", async () => {
  await startServer(18714, (request, response) => {
    response
      .writeHead(request.headers.authorization === "a" ? 200 : 403)
      .end("x");
  });
  const result = await run(scripted(18714), requestsTo(18714, "/1", "/2"));
  assert.deepEqual(summary(result, "/1"), [
    "alice:baseline:pass",
    "bob:denied:inconclusive",
    "anonymous:denied:pass",
  ]);
  assert.match(result.warnings.join(), /bob got nothing at all/);
});

test("checks prove that accounts are signed in, before and after", async () => {
  let bobRequests = 0;
  let bobLimit = 0;
  let open = false;
  let received = 0;
  await startServer(18715, (request, response) => {
    received++;
    const who = request.headers.authorization;
    if (who === "b") bobRequests++;
    const known =
      open || who === "a" || (who === "b" && bobRequests <= bobLimit);
    if (request.url === "/me") response.writeHead(known ? 200 : 401).end(who);
    else response.writeHead(who === "a" ? 200 : 403).end("x");
  });
  const config = scripted(18715, {
    accounts: {
      alice: account("a"),
      bob: {
        ...account("b"),
        check: { url: "http://localhost:18715/me", body: "b" },
      },
    },
  });
  await assert.rejects(
    run(config, requestsTo(18715, "/x")),
    /check for bob failed: it answered 401/,
  );
  assert.equal(received, 1);
  open = true;
  await assert.rejects(
    run(
      scripted(18715, {
        accounts: {
          alice: account("a"),
          bob: { ...account("b"), check: { url: "http://localhost:18715/me" } },
        },
      }),
      requestsTo(18715, "/x"),
    ),
    /also passes without credentials/,
  );
  open = false;
  bobRequests = 0;
  bobLimit = 2;
  const result = await run(config, requestsTo(18715, "/x", "/y"));
  assert.match(result.warnings.join(), /bob was signed out during the run/);
  assert.deepEqual(summary(result, "/x")[1], "bob:denied:inconclusive");
  bobRequests = 0;
  bobLimit = 100;
  const healthy = await run(config, requestsTo(18715, "/x"));
  assert.deepEqual(summary(healthy, "/x")[1], "bob:denied:pass");
});

test("sends each account's own credentials and nothing else, and follows no redirect", async () => {
  const seen: string[] = [];
  await startServer(18716, (request, response) => {
    seen.push(
      `${request.url} ${request.headers.authorization ?? "-"} ${request.headers["x-tenant"]}${request.headers.cookie ?? ""}`,
    );
    if (request.url === "/zip") {
      response
        .writeHead(200, { "Content-Encoding": "gzip" })
        .end(gzipSync('{"a":1}'));
    } else {
      response
        .writeHead(302, {
          Location: "http://127.0.0.1:18716/elsewhere?token=t",
        })
        .end();
    }
  });
  const requests = parseRequests(
    ["/zip", "/go"].map((path) => ({
      as: "alice",
      method: "GET",
      url: `http://localhost:18716${path}`,
      headers: {
        authorization: "stale",
        "X-Tenant": "acme",
        cookie: "sid=stale",
      },
    })),
  );
  const result = await run(scripted(18716), requests);
  assert.deepEqual(seen, [
    "/zip a acme",
    "/zip b acme",
    "/zip - acme",
    "/zip a acme",
    "/go a acme",
    "/go b acme",
    "/go - acme",
    "/go a acme",
  ]);
  assert.equal(result.sent, 8);
  assert.equal(result.rows[1]?.cells.bob?.outcome, "same");
  assert.equal(
    result.rows[1]?.cells.bob?.note,
    "redirects to http://127.0.0.1:18716/elsewhere",
  );
});

test("refuses hosts that are not listed, and keeps to the rate", async () => {
  const send = createSender({ ...scripted(18717), requestsPerSecond: 20 });
  const get = (url: string) =>
    send({ method: "GET", url: new URL(url), headers: {}, body: null });
  await assert.rejects(get("http://127.0.0.1:18717/"), /not in "hosts"/);
  await startServer(18717, (_, response) => response.end("ok"));
  const started = performance.now();
  for (let i = 0; i < 5; i++) await get("http://localhost:18717/");
  assert.ok(performance.now() - started >= 190);
});

test("needs something to replay", async () => {
  await assert.rejects(run(scripted(18718), []), /no requests to replay/);
  const write = parseRequests([
    { as: "alice", method: "POST", url: "http://localhost:18718/" },
  ]);
  await assert.rejects(run(scripted(18718), write), /Every request is a write/);
});

test("verifies certificates unless the host is excepted", async () => {
  const fixture = (name: string) =>
    readFile(new URL(`fixtures/${name}`, import.meta.url));
  // A self-signed certificate made for this test. Its key protects nothing.
  const server = createServer(
    {
      key: await fixture("localhost.key"),
      cert: await fixture("localhost.crt"),
    },
    (_, response) => response.end("ok"),
  );
  await new Promise<void>((done) => server.listen(18719, "127.0.0.1", done));
  after(() => server.close());
  const request = {
    method: "GET",
    url: new URL("https://localhost:18719/"),
    headers: {},
    body: null,
  };
  await assert.rejects(createSender(scripted(18719))(request), /self-signed/);
  const excepted = scripted(18719, {
    allowInvalidCertificates: ["localhost:18719"],
  });
  assert.equal((await createSender(excepted)(request)).status, 200);
});
