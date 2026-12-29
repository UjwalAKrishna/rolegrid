# rolegrid 1.0 specification

## Problem

Checking access control by hand means sending every request again as every account and comparing the answers by eye.
The answers never match exactly, because timestamps, request ids and ordering change on each send, and the result is
not kept, so the next release is checked from zero.

rolegrid replays requests the tester has already captured as each account and without credentials, prints a grid of
request by account, compares it with the results the tester expects, and fails a CI job when they differ.

Authorised testing only. The configuration must name the engagement and list the hosts that may be contacted.

## First version

1. Import from HAR, Burp XML and cURL (bash quoting). Captured credentials are removed. Requests to hosts that are
   not listed, static files, preflights and sign-out links are dropped, and counted.
2. Accounts in the configuration file: headers and cookies, with values from environment variables. An optional
   `check` request proves, before and after the run, that an account is signed in.
   An account can also have a refresh request, sent to a listed host. It signs the account in before the run, and
   once more when an answer matches the account's logged-out pattern, after which the request is tried again. If it
   still looks logged out, the result is inconclusive. Refresh credentials and captured values are never written.
3. Each request is replayed as every account plus `anonymous`, one at a time, under a rate cap.
4. The account the request was captured with is the baseline. It is sent first and last. Whatever differs between
   those two answers is ignored in the comparison. Array order is always ignored.
5. Expected results by rule: `allow`, `separate` (allowed, but must not receive the baseline's content), otherwise denied.
6. Every run is saved without response bodies. `diff` compares two runs.
7. A static HTML report in one file, without scripts.
8. `GET`, `HEAD` and `OPTIONS` only, unless `--allow-writes` is given.
9. With `--follow-redirects`, redirects of read-only requests are followed to listed hosts, at most 10, and each hop
   is recorded. A redirect to another host, to a sign-in page or to a sign-out link is recorded and not followed.
10. An answer that proves nothing is inconclusive, never a pass: failed baseline, server error, rate limiting,
   dead session, nothing stable to compare.

## Command line

| Command | Purpose |
| :-- | :-- |
| `init <host\|url> --engagement <text>` | Write a starter `rolegrid.json` |
| `import <file> --as <account>` | Add captured requests to `requests.json`; `-` reads stdin |
| `run` | Replay, print the grid, save the run; `--follow-redirects`, `--json` |
| `diff [old] [new]` | Compare two runs, by default the last two; `--json` |
| `report [run]` | Write the HTML report, by default for the last run |

Exit codes: 0 every marked result is as expected (`diff`: no change), 1 an unexpected result (`diff`: something
changed), 2 usage, configuration or runtime error, or an inconclusive result.

## Dependencies

No runtime dependencies. Development: TypeScript, Biome, `@types/node`.

## Test plan

- Unit: the three importers, configuration errors, host allowlist, comparison and learning, expectation rules, verdicts,
  diff, HTML escaping.
- Integration over real sockets against `examples/app.mjs`, a small multi-tenant app with deliberate access-control
  mistakes, in its broken and its fixed form.
- Session renewal against a server that issues and revokes tokens: reads, writes, failed and useless refreshes.
- Redirects: hops, hosts that are not listed, sign-in and sign-out pages, loops, writes.
- Command line: every command, exit codes, stdin and stdout.
- CI on Linux, macOS and Windows.

## Left out

Scanning, crawling, payloads, changing ids or parameters, sign-ins of more than one request, following redirects to other hosts or after writes, a proxy or browser
extension, storing response bodies, HTTP/2 and HTTP/3, WebSocket, multipart cURL forms.
