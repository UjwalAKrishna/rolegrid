<img src="assets/logo.svg" alt="" width="220">

# rolegrid

Replays requests you captured as every account, and shows who can read what in one grid.

[![CI](https://img.shields.io/github/actions/workflow/status/UjwalAKrishna/rolegrid/ci.yml?branch=main&label=CI)](https://github.com/UjwalAKrishna/rolegrid/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/rolegrid)](https://www.npmjs.com/package/rolegrid)
[![licence: MIT](https://img.shields.io/badge/licence-MIT-green)](LICENSE)

```sh
npm install -g rolegrid
```

[![rolegrid showing which accounts can read another tenant's invoice](assets/demo.gif)](assets/demo.mp4)

> **Authorised use only.** Test only systems you own or have written permission to test. rolegrid sends requests only to the hosts you list, but it cannot tell whether you were allowed to list them. You are responsible for having permission and for following the law and the rules of the engagement.

## Quick start

Needs Node.js 22 or later. Try it on the example app, which runs on your own machine and has four access-control mistakes built in:

```sh
git clone https://github.com/UjwalAKrishna/rolegrid.git
cd rolegrid && npm ci && npm run build
node examples/app.mjs          # in a second terminal

cd examples
node ../dist/cli.js import alice.har --as alice
node ../dist/cli.js import carol.sh --as carol
node ../dist/cli.js run
```

```text
request                     alice           bob              carol            anonymous
GET /settings               200 baseline    200 different    200 different    200 denied
GET /api/invoices/101       200 baseline  ! 200 same         200 same         401 denied
GET /api/projects/7         200 baseline    404 denied       200 same         401 denied
GET /api/reports/revenue    200 baseline  ! 200 same         200 same       ! 200 same
```

That is part of the output. Alice and Carol work for one customer, Bob for another. Bob gets Alice's invoice, and the revenue report needs no sign-in at all.

## Your own app

```sh
rolegrid init app.example.com --engagement "ACME web test, ref 2026-014"
```

1. Edit `rolegrid.json`: list your accounts and where their credentials come from.
2. Sign in as one account, use the app, and save the traffic: "Save all as HAR" in the browser's network panel, "Save items" in Burp Suite, or "Copy as cURL (bash)".
3. Import it, naming the account you used, and run:

```sh
export ALICE_COOKIE='session=...' BOB_COOKIE='session=...'
rolegrid import capture.har --as alice
rolegrid run
```

| Command | What it does |
| :-- | :-- |
| `init <host\|url> --engagement <text>` | Write a starter `rolegrid.json` |
| `import <file> --as <account>` | Add captured requests to `requests.json`. `-` reads stdin |
| `run` | Replay every request as every account, print the grid, save the run |
| `diff [old] [new]` | Compare two runs. Without files, the last two; with one, that file and the last run |
| `report [run]` | Write a static HTML report, of the last run by default |

| Flag | Applies to | Meaning |
| :-- | :-- | :-- |
| `--as <account>` | `import` | The account the capture was made with |
| `--format <name>` | `import` | `har`, `burp` or `curl`. Detected by default |
| `--allow-writes` | `run` | Also replay requests other than `GET`, `HEAD` and `OPTIONS` |
| `--follow-redirects` | `run` | Follow redirects of `GET`, `HEAD` and `OPTIONS` requests, to hosts in `hosts` only |
| `--strict` | `run` | Fail when a result has no expected result |
| `--config <file>` | `init`, `import`, `run` | Configuration (default `rolegrid.json`) |
| `--requests <file>` | `import`, `run` | Requests file (default `requests.json`). `-` is stdout or stdin |
| `--runs <dir>` | `run`, `diff`, `report` | Saved runs (default `rolegrid-runs`) |
| `--out <file>` | `report` | Report file (default `rolegrid-report.html`). `-` is stdout |
| `--json` | `run`, `diff` | Print JSON |

Exit codes: `0` everything is as expected (`diff`: no change), `1` something is not (`diff`: something changed), `2` usage or runtime error, or a result that proves nothing.

## Configuration

```json
{
  "engagement": "ACME web test, ref 2026-014",
  "hosts": ["app.example.com", "api.example.com:8443"],
  "accounts": {
    "alice": {
      "headers": { "Authorization": "Bearer ${ALICE_TOKEN}" },
      "check": { "url": "https://app.example.com/api/me", "body": "alice@" }
    },
    "bob": { "cookies": { "session": "${BOB_SESSION}" } }
  },
  "expect": [
    { "path": "/health", "allow": ["*"] },
    { "path": "/api/me", "separate": ["users"] },
    { "path": "/api/orders/*", "method": "GET", "allow": ["owner"] },
    { "path": "/api/admin/**", "allow": [] }
  ],
  "denied": { "body": ["Please sign in"] },
  "ignore": ["$.csrfToken"]
}
```

- `hosts` is the only place requests can go. An entry is a name, `name:port`, or `*.name` for subdomains (not the name itself). Without a port it means 443 for https and 80 for http. If one request in the file is on another host, nothing is sent.
- `accounts` hold `headers`, `cookies` or both. `${NAME}` is read from the environment. A request without credentials, `anonymous`, is always sent too.
- `check` is a page that only works signed in, and preferably text that only this account sees. It is requested before and after the run. Without it, an expired session is hard to tell from a correct refusal.
- `expect` marks the results. The first rule that matches the path, and `method` or `host` if given, decides. In paths, `*` matches within one segment and `**` across segments.
- `loggedOut` and `refresh` let an account sign in by itself; see [Sessions that end](#sessions-that-end).
- `denied` describes refusals that do not look like one: a `status`, text in the `body`, or text in the `location` of a redirect.
- `ignore` lists JSON paths that are never compared.
- `requestsPerSecond` defaults to 10. Requests are sent one at a time.
- `allowInvalidCertificates` lists hosts whose TLS certificate is not verified, for example a staging server with a self-signed one.
- Unknown keys are errors.

### Expected results

| In a rule | Meaning |
| :-- | :-- |
| `allow` | These accounts have access |
| `separate` | These accounts have access, but must not get the same content as the account in the capture. For lists and profile pages |
| not named | Must be denied |

Besides account names you can write `owner` (the account the request was captured with), `users` (every account), `anonymous` and `*` (everyone). Results of a request without a rule are `unmarked`: shown, but not judged.

### Sessions that end

Give an account a refresh request, and rolegrid signs it in before the run and again whenever its session ends:

```json
"bob": {
  "headers": { "Authorization": "Bearer {{token}}" },
  "loggedOut": { "status": [401], "body": ["Session expired"], "location": ["/login"] },
  "refresh": {
    "method": "POST",
    "url": "https://app.example.com/api/login",
    "headers": { "X-Client": "web" },
    "json": { "user": "bob", "password": "${BOB_PASSWORD}" },
    "capture": { "token": "json:data.token" }
  }
}
```

- `refresh` is one request to a host in `hosts`. `method` defaults to `POST`; the body is `json`, `form` or `body` (plain text). `${NAME}` works in its headers and body.
- `capture` names the values to take from the answer: `json:<path>`, `header:<name>` or `cookie:<name>`. Write them as `{{name}}` in the account's `headers` or `cookies`.
- `loggedOut` says what a dead session looks like; any match counts. When an answer matches, the refresh request is sent once and the request is tried again. If the second answer matches too, or the refresh fails, the result is inconclusive.
- Choose a pattern that only a dead session gives. If the app also answers 401 to a signed-in account that lacks access, `"status": [401]` turns those refusals into inconclusive results; match a text or a redirect instead.
- After three failures in a row no more refresh requests are sent for that account, so that it is not locked out. If the first sign-in fails, nothing is replayed.
- The refresh request and its answer are not saved or shown. Its `${NAME}` values and the captured values are masked in notes and warnings, unless they are shorter than four characters.

## How answers are compared

For each request, the account it was captured with goes first, then everyone else, then the first account again. What differs between its two answers, such as a request id or a timestamp, is left out of the comparison. The report lists what was left out. Array order never counts. Ids that stay the same do count, which is how another customer's order is told apart from yours.

| Result | Meaning |
| :-- | :-- |
| `baseline` | The account in the capture, and the request worked |
| `same` | The same content as the baseline |
| `different` | A successful answer with other content |
| `accepted` | A write that succeeded. Content is not compared |
| `denied` | 401, 403, 404 or another 4xx, a redirect to a sign-in page or away from content, or a match in `denied` |
| `error` | A 5xx, 408, 425 or 429 answer, a broken connection, or no answer within 30 seconds |

A result is **inconclusive** when it proves nothing: an error, a baseline that did not work, an account that turned out to be signed out, or `separate` content with nothing stable to compare. Inconclusive results are listed and give exit code 2, so they never look like a pass.

`!` marks an unexpected result and `?` an inconclusive one.

### Redirects

By default a redirect is not followed and its target is compared. With `--follow-redirects`, `run` goes on to the last answer and compares that, which shows whether a redirect leads to the same content. Every hop is listed for each account, in the grid, the JSON and the report, without its query.

A redirect is not followed, and listed with the reason, when it

- leaves the hosts in `hosts`,
- counts as a refusal, such as a redirect to a sign-in page,
- is a sign-out link, which would end the session.

An account that is redirected where the baseline got its answer directly is `same` if it ends up with the same content, and `denied` otherwise. More than 10 redirects are an `error`. Writes are never followed.

## Import

Captured `Authorization` and `Cookie` headers, common API key, token and CSRF headers, and every header that one of your accounts sets are removed. They are never written to `requests.json`. Everything else is kept, including a tenant header.

Dropped, with a count: requests to hosts that are not listed, static files, preflights, and sign-out links, which would end the session for the rest of the run. Importing the same request again adds nothing.

Credentials in a URL, such as `?access_token=`, are kept and would be sent for every account, so `import` warns about the common names. Remove them from `requests.json`. In runs and reports these values are hidden.

cURL commands need bash quoting. `-F` and `@file` are not supported.

## Writes

`POST`, `PUT`, `PATCH`, `DELETE` and all other methods are skipped unless you pass `--allow-writes`. That includes GraphQL queries sent with `POST`.

With the flag, every account sends each write once, anonymous first and the captured account last. If an account is allowed to delete something, it is gone, and later 404, 409, 410 and 412 answers for that request are inconclusive. Use test data you can lose.

## In CI

Commit `rolegrid.json` and `requests.json`, keep credentials in secrets, and run against a test environment:

```yaml
- run: npx rolegrid@1 run --strict
  env:
    ALICE_TOKEN: ${{ secrets.ALICE_TOKEN }}
    BOB_SESSION: ${{ secrets.BOB_SESSION }}
```

`run` fails on a result you did not expect. To fail on any change instead, commit a saved run and use `rolegrid diff baseline.json` after `run`.

Check `requests.json` before you commit it: bodies and URLs are stored as captured.

## Limits

- It checks the requests you give it and nothing else. It does not crawl, scan, guess ids or change parameters. No finding means no finding in these requests.
- New cookies in answers are ignored, except in the answer to a refresh request, so sessions that rotate on every request do not work. A sign-in that takes more than one request, or a one-time code, does not work either.
- Every account's credentials go to every host in `hosts`.
- Two accounts that both have an empty list, or the same data, look the same. Give test accounts different data.
- HTML and other text is compared piece by piece. If the page has a different number of pieces on each send, it cannot be compared. Values that are fixed for a session but differ between accounts, such as a CSRF token, count as different content unless they are in `ignore`, which works for JSON only.
- Bodies over 5 MiB are not compared.
- HTTP/1.1 only. No WebSocket, no HTTP/2-only servers.
- Runs hold no bodies and no credentials, but URLs, notes and JSON key names can be confidential.
- Tested with HAR, Burp XML and cURL samples written for the tests, not with exports of every browser or Burp version.

## Development

TypeScript on Node.js, no runtime dependencies. See [CONTRIBUTING.md](CONTRIBUTING.md). The behaviour is specified in [SPEC.md](SPEC.md).

The website in `website/` is static: `npx wrangler pages deploy website --project-name rolegrid`. When you change a file there, raise its `?v=` number.

Security reports: [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)
