# Launch pack

Post only after the repository is public, the package is on npm and the site is deployed. Fill in every bracketed placeholder, or delete the sentence.

## Hacker News

Title:

> Show HN: Rolegrid – replay your requests as every account, see who can read what

First comment:

> rolegrid takes requests you captured (HAR, Burp XML or cURL), replays them as each of your test accounts and without credentials, and prints a grid of request by account. You mark who should have access, and it exits with 1 when an answer is not what you expected, so it can run in CI.
>
> Two things took most of the work. Answers never match exactly, so the account in the capture asks twice, once before and once after everyone else, and whatever differs between its two answers is left out of the comparison. And a dead session is denied everywhere, which looks like perfect access control. So accounts can have a sign-in check that runs before and after, and a result that proves nothing is reported as inconclusive, never as a pass.
>
> Limits: it only checks requests you captured. It does not crawl, guess ids or log in. Read-only methods by default. No runtime dependencies.
>
> It is for apps you own or are authorised to test; you have to list the hosts. [Your own reason for building it.] I would most like to hear about cases where it says "as expected" and is wrong.

## Reddit

Read each subreddit's rules on self-promotion before posting; they change.

### r/webdev, r/SaaS or r/node (check whether project posts are allowed)

Title: How do you test that one customer cannot open another customer's data?

> I kept checking this by hand with two browsers, so I wrote a small command line tool. It replays captured requests as every test account and shows a grid of who got what. Rules say what is expected, and CI fails when that changes.
>
> It only finds problems in requests you captured. Do you cover this with integration tests per endpoint, or with something else?
>
> [repository link]

### r/netsec and r/AskNetsec (check whether tool posts are allowed)

Title: Access-control regression grid from HAR or Burp captures

> Request by account, with a baseline sent twice to learn which fields change, expected results by rule, and a diff between runs. It runs outside the proxy, so a retest is one command. For authorised testing; hosts have to be listed.
>
> [repository link]

## X

1. Bob can open Alice's invoice if he knows the number. rolegrid replays your captured requests as every account and shows a grid of who can read what.
2. Request ids and timestamps differ on every send. The first account asks twice, so the tool learns what to leave out.
3. An expired session gets 401 everywhere, which looks like great access control. rolegrid checks the sign-in before and after, and calls such results inconclusive.
4. Mark what you expect, and CI fails when it changes.
5. For apps you own or are authorised to test. Read-only by default. [repository link]

## LinkedIn

> Most multi-tenant apps check that you are signed in. Fewer check, on every endpoint, that the record you ask for is yours.
>
> rolegrid is an open source command line tool that replays captured requests as each test account and shows the answers in one grid. The team marks what is expected, and the next release is checked with one command.
>
> For apps you own or are authorised to test. [Your own experience here.]
>
> [repository link]

## Directories

Verify that each still accepts submissions: Terminal Trove, Console.dev, AlternativeTo, LibHunt, DevHunt, `awesome-pentest`, `awesome-api-security`, `awesome-burp-extensions` (only if it lists companion tools).

## Alternatives, for answering questions

- Autorize and AuthMatrix are Burp Suite extensions for the same question. They fit well if you work inside Burp and want results while you browse. rolegrid runs without Burp, keeps expected results in a file and has an exit code. Do not claim that nothing else does this.
- Integration tests for each endpoint are better where they exist: they also cover endpoints nobody captured.
