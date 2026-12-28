import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, resolveCredentials } from "../src/config.ts";
import { renderGrid } from "../src/grid.ts";
import { renderHtml } from "../src/html.ts";
import { type Run, replay } from "../src/replay.ts";
import { parseRequests } from "../src/requests.ts";
import { createSender } from "../src/send.ts";
import { startServer } from "./helpers.ts";

type Answer = [status: number, bodyOrLocation?: string];

/** Runs /start captured as alice against a server that answers `answer(url, who)`. */
async function follow(
  port: number,
  answer: (url: string, who: string) => Answer,
  {
    followRedirects = true,
    method = "GET",
    path = "/start",
    account = {},
  }: {
    followRedirects?: boolean;
    method?: string;
    path?: string;
    account?: object;
  } = {},
): Promise<{ result: Run; seen: string[] }> {
  const seen: string[] = [];
  await startServer(port, (request, response) => {
    const who = request.headers.authorization ?? "-";
    seen.push(
      `${request.method} ${request.headers.host?.split(":")[0]}${request.url} ${who}`,
    );
    const [status, text = ""] =
      request.url === "/open" ? [200, "open"] : answer(request.url ?? "", who);
    const isRedirect = status >= 300 && status < 400;
    response
      .writeHead(status, isRedirect ? { Location: text } : {})
      .end(isRedirect ? "" : text);
  });
  const config = parseConfig({
    engagement: "TEST-1",
    hosts: [`localhost:${port}`],
    accounts: {
      alice: { headers: { Authorization: "a" } },
      bob: { headers: { Authorization: "b" }, ...account },
    },
    expect: [
      { path: "/open", allow: ["*"] },
      { path: "/**", allow: ["owner"] },
    ],
    requestsPerSecond: 1000,
  });
  const result = await replay({
    config,
    credentials: resolveCredentials(config.accounts, {}),
    // Everybody may read /open, so that nobody is refused everywhere.
    requests: parseRequests(
      [path, "/open"].map((entry) => ({
        as: "alice",
        method,
        url: `http://localhost:${port}${entry}`,
      })),
    ),
    allowWrites: true,
    followRedirects,
    version: "0.0.0",
    send: createSender(config),
  });
  return { result, seen: seen.filter((line) => !line.includes("/open")) };
}

const cell = (result: Run, name: string) => {
  const found = result.rows[0]?.cells[name];
  assert.ok(found);
  return found;
};
const verdict = (result: Run, name: string) =>
  `${cell(result, name).outcome}:${cell(result, name).verdict}`;

test("finds the same content behind redirects and records each hop", async () => {
  const answer = (url: string): Answer => {
    if (url === "/start") return [301, "/moved?token=t#top"];
    if (url === "/moved?token=t") return [307, "http://localhost:18740/end"];
    return [200, "the invoice"];
  };
  const { result, seen } = await follow(18740, answer);
  assert.deepEqual(seen.slice(0, 3), [
    "GET localhost/start a",
    "GET localhost/moved?token=t a",
    "GET localhost/end a",
  ]);
  assert.equal(seen.length, 12);
  assert.equal(verdict(result, "bob"), "same:fail");
  assert.equal(cell(result, "bob").status, 200);
  assert.deepEqual(cell(result, "bob").redirects, [
    { status: 301, to: "http://localhost:18740/moved", stopped: null },
    { status: 307, to: "http://localhost:18740/end", stopped: null },
  ]);
  const grid = renderGrid(result, (_, text) => text, 120);
  assert.match(
    grid,
    /Redirects \(3\)\n {4}GET \/start\n {6}alice: 301 to http:\/\/localhost:18740\/moved, then 307 to /,
  );
  assert.match(renderHtml(result), /301 to http:\/\/localhost:18740\/moved</);
  assert.doesNotMatch(JSON.stringify(result), /token=t/);
});

test("without the flag nothing is followed or recorded", async () => {
  const { result, seen } = await follow(18741, () => [302, "/end"], {
    followRedirects: false,
  });
  assert.equal(seen.length, 4);
  assert.equal(cell(result, "bob").redirects, undefined);
});

test("does not follow a redirect that leaves the listed hosts, and says so", async () => {
  // The same server under a name that is not listed: a request there would be seen.
  const outside = "http://user:pw@127.0.0.1:18742/outside?code=1";
  const { result, seen } = await follow(18742, (url) =>
    url === "/start" ? [302, "/second"] : [302, outside],
  );
  assert.ok(seen.every((line) => line.startsWith("GET localhost/")));
  assert.equal(seen.length, 8);
  assert.deepEqual(cell(result, "bob").redirects, [
    { status: 302, to: "http://localhost:18742/second", stopped: null },
    {
      status: 302,
      to: "http://127.0.0.1:18742/outside",
      stopped: 'not in "hosts"',
    },
  ]);
  const shown = /302 to http:\/\/127\.0\.0\.1:18742\/outside \(not followed: /;
  assert.match(
    renderGrid(result, (_, text) => text, 120),
    shown,
  );
  assert.match(renderHtml(result), shown);
  assert.doesNotMatch(JSON.stringify(result), /user:pw|code=1/);
});

test("other ports and schemes leave the listed hosts too", async () => {
  const to = ["http://localhost:18799/", "ftp://localhost/", "http://[/"];
  let next = 0;
  const { result } = await follow(18743, () => [302, to[next++ % 3]]);
  const stopped = ["alice", "bob", "anonymous"].map(
    (name) => cell(result, name).redirects?.[0]?.stopped,
  );
  assert.equal(stopped.filter((why) => why === "not a URL").length, 1);
  assert.ok(!stopped.includes(null) && !stopped.includes(undefined));
});

test("a redirect to a sign-in page stays a refusal", async () => {
  const { result, seen } = await follow(18744, (url, who) => {
    if (url === "/login") return [200, "Sign in"];
    return who === "a" ? [200, "private"] : [302, "/login"];
  });
  assert.equal(verdict(result, "bob"), "denied:pass");
  assert.equal(
    cell(result, "bob").redirects?.[0]?.stopped,
    "counts as a refusal",
  );
  assert.ok(!seen.some((line) => line.includes("/login")));
});

test("being sent elsewhere is a refusal, unless the content is the same", async () => {
  const { result } = await follow(18745, (url, who) => {
    if (url === "/home") return [200, "welcome"];
    if (url === "/v2") return [200, "private"];
    if (who === "a") return [200, "private"];
    return [302, who === "b" ? "/home" : "/v2"];
  });
  assert.equal(verdict(result, "bob"), "denied:pass");
  assert.equal(verdict(result, "anonymous"), "same:fail");
});

test("being sent elsewhere proves nothing without stable content", async () => {
  let count = 0;
  const { result } = await follow(18746, (url, who) => {
    if (url !== "/start" || who === "a") return [200, `${count++}`];
    return [302, "/v2"];
  });
  assert.equal(verdict(result, "bob"), "denied:inconclusive");
});

test("never follows a sign-out link or an endless chain", async () => {
  const out = await follow(18747, () => [302, "/logout"]);
  assert.equal(out.seen.length, 4);
  assert.equal(cell(out.result, "bob").redirects?.[0]?.stopped, "signs out");

  const loop = await follow(18748, () => [302, "/start"]);
  assert.equal(verdict(loop.result, "bob"), "error:inconclusive");
  assert.match(cell(loop.result, "bob").note ?? "", /more than 10 redirects/);
  assert.equal(loop.seen.length, 4 * 11);
});

test("writes are not followed", async () => {
  const { result, seen } = await follow(18749, () => [307, "/again"], {
    method: "POST",
  });
  assert.equal(seen.length, 3);
  assert.equal(cell(result, "bob").redirects, undefined);
});

test("an ended session is noticed behind a redirect and the chain starts again", async () => {
  let token = 0;
  const { result, seen } = await follow(
    18750,
    (url, who) => {
      if (url === "/token") return [200, JSON.stringify({ t: `t${++token}` })];
      if (url === "/start") return [302, "/end"];
      return who === "a" || who === "t2" ? [200, who] : [401];
    },
    {
      account: {
        headers: { Authorization: "{{t}}" },
        loggedOut: { status: [401] },
        refresh: {
          url: "http://localhost:18750/token",
          capture: { t: "json:t" },
        },
      },
    },
  );
  assert.equal(verdict(result, "bob"), "different:fail");
  assert.deepEqual(result.renewals, { bob: 1 });
  assert.deepEqual(
    seen.filter((line) => / t\d$/.test(line)),
    ["/start t1", "/end t1", "/start t2", "/end t2"].map(
      (line) => `GET localhost${line}`,
    ),
  );
});
