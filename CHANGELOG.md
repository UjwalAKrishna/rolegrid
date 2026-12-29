# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and the project uses Semantic Versioning.

## [1.0.0] - 2026-12-29

Initial release.

### Added

- Import from HAR, Burp Suite XML and cURL, without the captured credentials
- Replay of each request as every account and as nobody, limited to listed hosts and to read-only methods by default
- Comparison that ignores what changes between two baseline answers, and array order
- Expected results by rule, sign-in checks, and inconclusive results that never pass
- Accounts that sign in with a refresh request, and again when their session ends
- `--follow-redirects` for read-only requests, to listed hosts only, with every hop recorded
- Saved runs, `diff`, and a static HTML report
