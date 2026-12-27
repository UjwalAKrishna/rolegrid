import assert from "node:assert/strict";
import { test } from "node:test";
import { detectFormat, parseCapture } from "../src/capture.ts";
import { parseConfig } from "../src/config.ts";
import {
  assertReplayable,
  type Captured,
  formatRequests,
  mergeRequests,
  parseRequests,
  redactUrl,
  requestId,
  selectRequests,
} from "../src/requests.ts";

const config = parseConfig({
  engagement: "TEST-1",
  hosts: ["app.example.com"],
  accounts: { alice: { headers: { "X-Session": "a" } } },
});

const har = (...requests: object[]) =>
  JSON.stringify({
    log: { entries: requests.map((request) => ({ request })) },
  });

test("reads requests from a HAR file", () => {
  const [get, post, form] = parseCapture(
    har(
      {
        method: "GET",
        url: "https://app.example.com/a",
        headers: [{ name: "Accept", value: "*/*" }],
      },
      {
        method: "POST",
        url: "https://app.example.com/b",
        headers: [],
        postData: { mimeType: "application/json", text: '{"a":1}' },
      },
      {
        method: "POST",
        url: "https://app.example.com/c",
        headers: [],
        postData: {
          mimeType: "application/x-www-form-urlencoded",
          params: [{ name: "q", value: "a b&c" }],
        },
      },
    ),
  );
  assert.deepEqual(get, {
    method: "GET",
    url: "https://app.example.com/a",
    headers: [["Accept", "*/*"]],
    body: null,
  });
  assert.equal(post?.body?.toString(), '{"a":1}');
  assert.equal(form?.body?.toString(), "q=a+b%26c");
});

test("reads requests from Burp Suite XML, encoded or not", () => {
  const raw =
    "POST /b?x=1 HTTP/1.1\r\nHost: app.example.com\r\nCookie: sid=1\r\nX-A: 1:2\r\n\r\n<item>]] body\r\n\r\nend";
  const xml = (request: string) => `<?xml version="1.0"?>
<!DOCTYPE items [
<!ELEMENT items (item*)>
<!ATTLIST items burpVersion CDATA "">
<!ENTITY x "expanded">
]>
<items burpVersion="2026.1" exportTime="now">
  <item>
    <time>now</time>
    <url><![CDATA[https://app.example.com/b?x=1]]></url>
    <host ip="192.0.2.1">app.example.com</host>
    ${request}
    <response base64="true"><![CDATA[SFRUUA==]]></response>
  </item>
</items>`;
  for (const request of [
    `<request base64="true"><![CDATA[${Buffer.from(raw).toString("base64")}]]></request>`,
    `<request base64="false"><![CDATA[${raw}]]></request>`,
  ]) {
    const [entry, ...others] = parseCapture(xml(request));
    assert.equal(others.length, 0);
    assert.equal(entry?.method, "POST");
    assert.equal(entry?.url, "https://app.example.com/b?x=1");
    assert.deepEqual(entry?.headers.at(-1), ["X-A", "1:2"]);
    assert.equal(entry?.body?.toString(), "<item>]] body\r\n\r\nend");
  }
  assert.throws(() => parseCapture("<html></html>"), /not a Burp Suite/);
  assert.throws(
    () => parseCapture("<items><item><url>x</url></item></items>"),
    /Item 1 has no url or no request/,
  );
});

test("reads curl commands as browsers write them", () => {
  const [get, post, tail] =
    parseCapture(`curl 'https://app.example.com/a?b=1&c=2' \\
  -H 'accept: application/json' \\
  -b 'sid=secret' \\
  --compressed ;
curl -X PUT "https://app.example.com/it" --data-raw $'{"name":"O\\'Neil \\u00e9","at":"@home"}' -H "x-empty;" &
# a comment
curl -sG app.example.com/s -d a=1 --data-urlencode 'q=x y'`);
  assert.equal(get?.url, "https://app.example.com/a?b=1&c=2");
  assert.equal(get?.method, "GET");
  assert.deepEqual(get?.headers, [["accept", "application/json"]]);
  assert.equal(post?.method, "PUT");
  assert.equal(
    post?.body?.toString(),
    '{"name":"O\'Neil \u00e9","at":"@home"}',
  );
  assert.deepEqual(post?.headers[0], ["x-empty", ""]);
  assert.equal(tail?.url, "http://app.example.com/s?a=1&q=x%20y");
  assert.equal(tail?.method, "GET");
});

test("curl: explains what it cannot read", () => {
  const cases: [string, RegExp][] = [
    ["curl -F a=b http://x.test", /option -F is not supported/],
    ["curl -d @secret.txt http://x.test", /file \(@secret.txt\)/],
    ["curl 'http://x.test", /never closed/],
    ["curl -H", /-H needs a value/],
    ["curl -s", /no URL/],
    ["curl http://a.test http://b.test", /more than one URL/],
    ['curl ^"http://x.test^"', /Copy as cURL \(bash\)/],
    [
      "curl http://a.test\nwget http://b.test",
      /Command 2 does not start with curl/,
    ],
  ];
  for (const [source, expected] of cases) {
    assert.throws(() => parseCapture(source), expected, source);
  }
});

test("tells the formats apart", () => {
  assert.equal(detectFormat('\uFEFF {"log":{}}'), "har");
  assert.equal(detectFormat("<?xml version='1.0'?><items/>"), "burp");
  assert.equal(detectFormat("curl http://x.test"), "curl");
  assert.throws(() => detectFormat("GET / HTTP/1.1"), /Expected a HAR file/);
  assert.throws(() => parseCapture("{"), /not valid JSON/);
  assert.throws(() => parseCapture("{}"), /log must be an object/);
});

const captured = (url: string, extra: Partial<Captured> = {}): Captured => ({
  method: "GET",
  url,
  headers: [],
  body: null,
  ...extra,
});

test("keeps no captured credential and nothing outside the allowlist", () => {
  const { requests, dropped, urlCredentials } = selectRequests(
    [
      captured("https://user:pw@app.example.com/a?access_token=t&page=2#top", {
        headers: [
          [":authority", "app.example.com"],
          ["Host", "app.example.com"],
          ["authorization", "Bearer secret"],
          ["Cookie", "sid=secret"],
          ["X-API-Key", "secret"],
          ["x-csrf-token", "secret"],
          ["x-session", "secret"],
          ["If-None-Match", "x"],
          ["Accept", "text/html"],
          ["accept", "text/plain"],
          ["X-Tenant", "acme"],
        ],
      }),
      captured("https://tracker.example.net/collect"),
      captured("https://app.example.com/app.js"),
      captured("https://app.example.com/logout"),
      captured("https://app.example.com/a", { method: "OPTIONS" }),
      captured("/relative"),
    ],
    "alice",
    config,
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.headers, {
    Accept: "text/html, text/plain",
    "X-Tenant": "acme",
  });
  assert.equal(
    requests[0]?.url.href,
    "https://app.example.com/a?access_token=t&page=2",
  );
  assert.deepEqual(urlCredentials, ["access_token"]);
  assert.deepEqual(dropped, {
    "host not listed (tracker.example.net)": 1,
    "static file": 1,
    "sign-out link": 1,
    "preflight or tunnel": 1,
    "not a full URL": 1,
  });
  assert.ok(!formatRequests(requests).includes("secret"));
  assert.equal(
    redactUrl(requests[0]?.url as URL),
    "https://app.example.com/a?access_token=redacted&page=2",
  );
});

test("the requests file round-trips and is not filled twice", () => {
  const { requests } = selectRequests(
    [
      captured("https://app.example.com/a", {
        method: "post",
        body: Buffer.from("h\u00e9"),
      }),
      captured("https://app.example.com/a", {
        method: "POST",
        body: Buffer.from([0xff, 0]),
      }),
    ],
    "alice",
    config,
  );
  const again = parseRequests(JSON.parse(formatRequests(requests)));
  assert.deepEqual(again, requests);
  assert.equal(new Set(again.map(requestId)).size, 2);
  assert.equal(mergeRequests(again, requests), 0);
});

test("refuses a requests file that leaves the allowlist", () => {
  const one = (extra: object) =>
    parseRequests([
      { as: "alice", method: "GET", url: "https://app.example.com/", ...extra },
    ]);
  assert.doesNotThrow(() => assertReplayable(one({}), config));
  assert.throws(
    () => assertReplayable(one({ url: "https://evil.test/" }), config),
    /not in "hosts". Nothing was sent/,
  );
  assert.throws(
    () => assertReplayable(one({ as: "bob" }), config),
    /not an account/,
  );
  assert.throws(
    () => assertReplayable(one({ as: "anonymous" }), config),
    /not an account/,
  );
  assert.throws(
    () => one({ url: "https://a:b@app.example.com/" }),
    /credentials/,
  );
  assert.throws(() => one({ method: "GET / HTTP/1.1" }), /not an HTTP method/);
  assert.throws(() => one({ expect: "x" }), /unknown key/);
  assert.throws(() => parseRequests({}), /array/);
});
