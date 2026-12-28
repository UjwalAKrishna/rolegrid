import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { parseConfig, resolveCredentials } from "../src/config.ts";
import { renderGrid } from "../src/grid.ts";
import { renderHtml } from "../src/html.ts";
import { type Run, replay } from "../src/replay.ts";
import { parseRequests } from "../src/requests.ts";
import { createSender } from "../src/send.ts";
import { startServer } from "./helpers.ts";

const env = { ALICE_PASSWORD: 'p"w&alice', BOB_PASSWORD: "pw-bob-secret" };

const signIn = (port: number, name: string, extra: object = {}) => ({
  headers: { Authorization: "Bearer {{token}}" },
  loggedOut: { status: [401] },
  refresh: {
    url: `http://localhost:${port}/login`,
    json: { user: name, password: `\${${name.toUpperCase()}_PASSWORD}` },
    capture: { token: "json:data.token" },
  },
  ...extra,
});

function configFor(port: number, extra: object = {}) {
  return parseConfig({
    engagement: "TEST-1",
    hosts: [`localhost:${port}`],
    accounts: { alice: signIn(port, "alice"), bob: signIn(port, "bob") },
    // An account that is refused everywhere is inconclusive, so tests let bob see /open.
    expect: [
      { path: "/open", allow: ["users"] },
      { path: "/**", allow: ["owner"] },
    ],
    requestsPerSecond: 1000,
    ...extra,
  });
}

function run(
  config: ReturnType<typeof parseConfig>,
  port: number,
  paths: string[],
  method = "GET",
): Promise<Run> {
  return replay({
    config,
    credentials: resolveCredentials(config.accounts, env),
    requests: parseRequests(
      paths.map((path) => ({
        as: "alice",
        method,
        url: `http://localhost:${port}${path}`,
      })),
    ),
    allowWrites: method !== "GET",
    version: "0.0.0",
    send: createSender(config),
  });
}

const mayRead = (who: string, url = "") => who === "alice" || url === "/open";

const cells = (result: Run, row = 0) =>
  Object.entries(result.rows[row]?.cells ?? {}).map(
    ([name, cell]) => `${name}:${cell.outcome}:${cell.verdict}`,
  );

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

interface App {
  logins: string[];
  /** Ends the session of an account. */
  end: (name: string) => void;
}

/** Issues tokens at /login. `page` answers signed-in requests; others get 401. */
async function tokenApp(
  port: number,
  page: (
    who: string,
    request: IncomingMessage,
    response: ServerResponse,
    app: App,
  ) => void,
): Promise<App> {
  const tokens = new Map<string, string>();
  let count = 0;
  const app: App = {
    logins: [],
    end: (name) => {
      for (const [token, who] of tokens) if (who === name) tokens.delete(token);
    },
  };
  await startServer(port, async (request, response) => {
    if (request.url === "/login") {
      const body = await readBody(request);
      app.logins.push(body);
      const token = `token-${++count}-issued`;
      const { user } = JSON.parse(body);
      app.end(user);
      tokens.set(token, user);
      response.end(JSON.stringify({ data: { token } }));
      return;
    }
    const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
    const who = tokens.get(token);
    if (who) page(who, request, response, app);
    else response.writeHead(401).end("who are you");
  });
  return app;
}

test("signs in before the run and renews a session that ends during it", async () => {
  let served = 0;
  const app = await tokenApp(18730, (who, { url }, response, self) => {
    // Both sessions end now and then, for bob in the middle of a row.
    served++;
    if (served === 2 || served === 5) self.end("bob");
    if (served === 4) self.end("alice");
    response.writeHead(mayRead(who, url) ? 200 : 403).end("private");
  });
  const result = await run(configFor(18730), 18730, ["/1", "/2", "/open"]);
  for (const row of [0, 1]) {
    assert.deepEqual(cells(result, row), [
      "alice:baseline:pass",
      "bob:denied:pass",
      "anonymous:denied:pass",
    ]);
  }
  assert.deepEqual(JSON.parse(app.logins[0] ?? ""), {
    user: "alice",
    password: 'p"w&alice',
  });
  assert.deepEqual(result.renewals, { alice: 1, bob: 2 });
  // 2 sign-ins, 3 x 4 requests, and for each renewal a refresh and a second try.
  assert.equal(result.sent, 2 + 12 + 3 * 2);
  assert.match(
    renderGrid(result, (_, text) => text, 120),
    /Sessions renewed: alice \(1\), bob \(2\)/,
  );
});

test("a cell that still looks signed out after a refresh is inconclusive", async () => {
  const app = await tokenApp(18731, (who, request, response) => {
    if (who === "bob" && request.url === "/x") response.writeHead(401).end();
    else response.end(`${who} ${request.url}`);
  });
  const result = await run(configFor(18731), 18731, ["/x", "/open"]);
  assert.deepEqual(cells(result), [
    "alice:baseline:pass",
    "bob:denied:inconclusive",
    // Nobody signs anonymous in, so its 401 is a real refusal.
    "anonymous:denied:pass",
  ]);
  assert.match(
    result.rows[0]?.cells.bob?.note ?? "",
    /still looks signed out after a refresh/,
  );
  assert.equal(app.logins.length, 3);
  assert.deepEqual(result.warnings, []);
});

test("a signed-out page with status 200 is not taken for content", async () => {
  await tokenApp(18732, (who, _, response) => {
    response.end(who === "bob" ? "Session expired" : "private");
  });
  const pattern = { loggedOut: { status: [401], body: ["Session expired"] } };
  const result = await run(
    configFor(18732, {
      accounts: {
        alice: signIn(18732, "alice", pattern),
        bob: signIn(18732, "bob", pattern),
      },
    }),
    18732,
    ["/x"],
  );
  assert.equal(cells(result)[1], "bob:denied:inconclusive");
});

test("stops asking for new sessions after three failures", async () => {
  const app = await tokenApp(18733, (who, _, response) => {
    response.writeHead(who === "bob" ? 401 : 200).end("private");
  });
  const paths = ["/1", "/2", "/3", "/4", "/5"];
  const result = await run(configFor(18733), 18733, paths);
  const bob = app.logins.filter((body) => body.includes("bob"));
  assert.equal(bob.length, 1 + 3);
  for (const row of paths.keys()) {
    assert.equal(cells(result, row)[1], "bob:denied:inconclusive");
  }
  assert.match(
    result.warnings.join("\n"),
    /bob: no more refresh requests after 3/,
  );
});

test("an expired baseline proves nothing, even where a refusal is expected", async () => {
  await tokenApp(18734, (_, __, response) => response.writeHead(401).end());
  const config = configFor(18734, { expect: [{ path: "/**", allow: [] }] });
  const result = await run(config, 18734, ["/x"]);
  assert.equal(cells(result)[0], "alice:denied:inconclusive");
});

test("writes are tried again after a refresh", async () => {
  const done: string[] = [];
  await tokenApp(18735, (who, { url }, response, self) => {
    if (url === "/x") done.push(who);
    self.end("alice");
    response.writeHead(mayRead(who, url) ? 204 : 403).end();
  });
  const result = await run(configFor(18735), 18735, ["/x", "/open"], "DELETE");
  assert.deepEqual(cells(result), [
    "alice:baseline:pass",
    "bob:denied:pass",
    "anonymous:denied:pass",
  ]);
  // The attempt with the ended session did nothing, so alice deleted once.
  assert.deepEqual(done, ["bob", "alice"]);
});

test("takes a cookie from a form sign-in, and hides secrets the target echoes", async () => {
  const bodies: string[] = [];
  await startServer(18736, async (request, response) => {
    const body = await readBody(request);
    if (request.url === "/login") {
      bodies.push(`${request.headers["content-type"]} ${body}`);
      const who = new URLSearchParams(body).get("user");
      response
        .writeHead(302, {
          Location: "/home",
          "Set-Cookie": ["lang=en", `sid=cookie-of-${who}; HttpOnly`],
        })
        .end();
    } else if (
      request.url === "/open" ||
      request.headers.cookie === "sid=cookie-of-alice; tz=utc"
    ) {
      response.end("private");
    } else {
      const location = `/start/pw-bob-secret/${encodeURIComponent(request.headers.cookie ?? "")}/cookie-of-bob`;
      response.writeHead(302, { Location: location }).end();
    }
  });
  const account = (name: string) => ({
    cookies: { sid: "{{sid}}", tz: "utc" },
    loggedOut: { location: ["/login"] },
    refresh: {
      url: "http://localhost:18736/login",
      form: { user: name, password: `\${${name.toUpperCase()}_PASSWORD}` },
      capture: { sid: "cookie:sid" },
    },
  });
  const config = configFor(18736, {
    accounts: { alice: account("alice"), bob: account("bob") },
  });
  const result = await run(config, 18736, ["/x", "/open"]);
  assert.equal(
    bodies[0],
    "application/x-www-form-urlencoded user=alice&password=p%22w%26alice",
  );
  assert.equal(cells(result)[1], "bob:denied:pass");
  assert.match(
    result.rows[0]?.cells.bob?.note ?? "",
    /redirects to \/start\/\[redacted\]/,
  );
  const written =
    JSON.stringify(result) +
    renderHtml(result) +
    renderGrid(result, (_, text) => text, 120);
  assert.doesNotMatch(written, /pw-bob-secret|cookie-of|alice&password|p"w/);
});

test("sends nothing else when the first sign-in fails", async () => {
  const seen: string[] = [];
  let answer: [number, string] = [403, "{}"];
  await startServer(18737, (request, response) => {
    seen.push(request.url ?? "");
    response.writeHead(answer[0]).end(answer[1]);
  });
  const attempt = () => run(configFor(18737), 18737, ["/x"]);
  await assert.rejects(
    attempt(),
    /sign in alice: .* answered 403\. No request/,
  );
  answer = [200, "{}"];
  await assert.rejects(attempt(), /has no json:data\.token/);
  answer = [200, '{"data":{"token":"a\\r\\nb: c"}}'];
  await assert.rejects(attempt(), /cannot be used in a header/);
  answer = [200, '{"data":{"token":"shared"}}'];
  await assert.rejects(attempt(), /alice and bob have the same credentials/);
  assert.deepEqual([...new Set(seen)], ["/login"]);
});

test("rejects a refresh that cannot work", () => {
  const alice = signIn(18738, "alice");
  const cases: [object, RegExp][] = [
    [
      { refresh: { ...alice.refresh, url: "http://other.test/login" } },
      /refresh\.url is on other\.test, which is not in "hosts"/,
    ],
    [{ refresh: undefined }, /has no "refresh"|needs both/],
    [{ loggedOut: undefined }, /needs both/],
    [{ loggedOut: {} }, /needs a status, body or location/],
    [{ headers: { A: "{{other}}" } }, /\{\{other\}\}, which is not in/],
    [{ headers: { A: "fixed" } }, /never uses/],
    [{ refresh: { ...alice.refresh, form: {} } }, /form and json/],
    [
      { refresh: { ...alice.refresh, capture: { token: "xml:a" } } },
      /capture\.token must be/,
    ],
    [{ refresh: { ...alice.refresh, methd: "GET" } }, /unknown key "methd"/],
  ];
  for (const [change, expected] of cases) {
    const accounts = { alice: { ...alice, ...change } };
    assert.throws(
      () =>
        configFor(18738, { accounts: JSON.parse(JSON.stringify(accounts)) }),
      expected,
      JSON.stringify(change),
    );
  }
  assert.throws(
    () => resolveCredentials(configFor(18738).accounts, {}),
    /accounts\.alice needs the environment variable ALICE_PASSWORD/,
  );
});
