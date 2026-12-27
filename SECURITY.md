# Security Policy

## Supported versions

Only the latest release of rolegrid receives security fixes. Older versions are not patched; upgrade to the most recent release.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report vulnerabilities through GitHub private vulnerability reporting on this repository: go to the **Security** tab and choose **Report a vulnerability**. This keeps the report private between you and the maintainers until a fix is available.

Include:

- the rolegrid version (`rolegrid --version`) and Node.js version
- the steps or input needed to reproduce the issue
- the impact you expect

You can expect an acknowledgement within a few business days. Confirmed issues are fixed in a new release, and the advisory is published once users have had a reasonable chance to upgrade.

## Scope

These are vulnerabilities:

- a request sent to a host that is not listed in `hosts`, or a write sent without `--allow-writes`
- captured credentials written to the requests file, or account credentials written to a run or a report
- one account's credentials sent with another account's request, or with an anonymous one
- content from a target that runs script in the HTML report or sends control codes to the terminal
- an inconclusive or unexpected result reported as expected

These are documented limits, not vulnerabilities: credentials under unusual names that are kept in URLs, bodies or headers, and mistakes in requests that were never captured.

Do not include client data, credentials or logs of real engagements in a report.
