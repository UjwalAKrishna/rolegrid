#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { text as readAll } from "node:stream/consumers";
import { parseArgs, styleText } from "node:util";
import { FORMATS, type Format, parseCapture } from "./capture.ts";
import { loadConfig, parseConfig, resolveCredentials } from "./config.ts";
import {
  type Paint,
  plural,
  printable,
  renderDiff,
  renderGrid,
} from "./grid.ts";
import { renderHtml } from "./html.ts";
import { replay } from "./replay.ts";
import {
  assertReplayable,
  formatRequests,
  mergeRequests,
  parseRequests,
  READ_ONLY,
  type StoredRequest,
  selectRequests,
} from "./requests.ts";
import { diffRuns, listRuns, loadRun, saveRun, totals } from "./runs.ts";
import { createSender } from "./send.ts";
import { parseJson } from "./validate.ts";

const HELP = `Usage: rolegrid <command> [flags]

Replays captured requests as every account and shows who can read what.
Only test systems you own or have written permission to test.

Commands:
  init <host|url>        Write a starter rolegrid.json
  import <file>          Add requests from HAR, Burp XML or cURL ("-" reads stdin)
  run                    Replay every request as every account, and save the run
  diff [old] [new]       Compare two runs (default: the last two; with one file,
                         that file and the last run)
  report [run]           Write an HTML report (default: the last run)

Flags:
  --engagement <text>    init: who authorised the test, or a reference (required)
  --as <account>         import: the account the capture was made with (required)
  --format <name>        import: har, burp or curl (default: detected)
  --allow-writes         run: also replay POST, PUT, PATCH, DELETE and so on
  --follow-redirects     run: follow redirects of reads, to listed hosts only
  --strict               run: fail when a result has no expected result
  --config <file>        init, import, run: configuration (default: rolegrid.json)
  --requests <file>      import, run: requests file (default: requests.json);
                         "-" writes to stdout or reads stdin
  --runs <dir>           run, diff, report: saved runs (default: rolegrid-runs)
  --out <file>           report: file to write (default: rolegrid-report.html);
                         "-" is stdout
  --json                 run, diff: print JSON
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes: 0 as expected (diff: no change), 1 unexpected results (diff: something
changed), 2 usage or runtime error, or inconclusive results.
`;

const OPTIONS = {
  engagement: { type: "string" },
  as: { type: "string" },
  format: { type: "string" },
  "allow-writes": { type: "boolean" },
  "follow-redirects": { type: "boolean" },
  strict: { type: "boolean" },
  config: { type: "string" },
  requests: { type: "string" },
  runs: { type: "string" },
  out: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

type Flag = keyof typeof OPTIONS;

const FLAGS: Record<string, Flag[]> = {
  init: ["engagement", "config"],
  import: ["as", "format", "config", "requests"],
  run: [
    "allow-writes",
    "follow-redirects",
    "strict",
    "config",
    "requests",
    "runs",
    "json",
  ],
  diff: ["runs", "json"],
  report: ["runs", "out"],
};

const CONFIG = "rolegrid.json";
const REQUESTS = "requests.json";
const RUNS = "rolegrid-runs";
const REPORT = "rolegrid-report.html";

class UsageError extends Error {}

function parseCommandLine(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [command, ...rest] = positionals;
  if (values.version) return { command: "version", rest, values };
  if (values.help || command === undefined)
    return { command: "help", rest, values };
  const allowed = FLAGS[command];
  if (!allowed) throw new UsageError(`Unknown command "${command}"`);
  for (const flag of Object.keys(values) as Flag[]) {
    if (!allowed.includes(flag))
      throw new UsageError(`--${flag} does not apply to "${command}"`);
  }
  return { command, rest, values };
}

type Values = ReturnType<typeof parseCommandLine>["values"];

const say = (line: string) => process.stderr.write(`${line}\n`);

const paint: Paint = (colour, value) => {
  const wanted = process.env.NO_COLOR
    ? false
    : process.env.FORCE_COLOR === "1" || process.stdout.isTTY === true;
  return wanted ? styleText(colour, value, { validateStream: false }) : value;
};

async function readVersion(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return manifest.version;
}

function one(rest: string[], what: string): string {
  if (rest.length !== 1 || !rest[0]) throw new UsageError(`Expected ${what}`);
  return rest[0];
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

async function init(rest: string[], values: Values): Promise<number> {
  const site = one(rest, "one host or URL, for example: init app.example.com");
  if (!values.engagement?.trim()) {
    throw new UsageError(
      'init needs --engagement "<who authorised this test, or a reference>"',
    );
  }
  const host = /^https?:\/\//i.test(site) ? new URL(site).host : site;
  const config = {
    engagement: values.engagement,
    hosts: [host],
    accounts: {
      alice: { headers: { Cookie: "${ALICE_COOKIE}" } },
      bob: { headers: { Cookie: "${BOB_COOKIE}" } },
    },
    expect: [],
  };
  parseConfig(config);
  const file = values.config ?? CONFIG;
  try {
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, {
      flag: "wx",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`${file} already exists; it was not changed`);
  }
  process.stdout.write(
    `Wrote ${file} for ${host} with two accounts, alice and bob.\nTheir cookies come from ALICE_COOKIE and BOB_COOKIE. Edit the file to match your app.\n`,
  );
  return 0;
}

async function readRequests(file: string): Promise<StoredRequest[]> {
  const source =
    file === "-" ? await readAll(process.stdin) : await readFile(file, "utf8");
  try {
    return parseRequests(parseJson(source, "The file"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

async function importCapture(rest: string[], values: Values): Promise<number> {
  const file = one(rest, 'one capture file, or "-" for stdin');
  const config = await loadConfig(values.config ?? CONFIG);
  const names = config.accounts.map((account) => account.name);
  if (!values.as || !names.includes(values.as)) {
    throw new UsageError(
      `import needs --as <account>: the account the capture was made with, one of ${names.join(", ")}`,
    );
  }
  if (
    values.format !== undefined &&
    !FORMATS.includes(values.format as Format)
  ) {
    throw new UsageError(`--format must be one of ${FORMATS.join(", ")}`);
  }
  const source =
    file === "-" ? await readAll(process.stdin) : await readFile(file, "utf8");
  const captured = parseCapture(source, values.format as Format | undefined);
  const { requests, dropped, urlCredentials } = selectRequests(
    captured,
    values.as,
    config,
  );

  const target = values.requests ?? REQUESTS;
  let all: StoredRequest[] = [];
  if (target !== "-") {
    try {
      all = await readRequests(target);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  const added = mergeRequests(all, requests);
  if (target === "-") process.stdout.write(formatRequests(all));
  else await writeFile(target, formatRequests(all), { mode: 0o600 });

  const report =
    target === "-" ? say : (line: string) => process.stdout.write(`${line}\n`);
  const repeated = requests.length - added;
  report(
    `Added ${plural(added, "request")} as ${values.as}${target === "-" ? "" : ` to ${target}`}${repeated > 0 ? `, ${repeated} already there` : ""}. Captured credentials were left out.`,
  );
  const reasons = Object.entries(dropped).map(
    ([reason, count]) => `${count} ${reason}`,
  );
  if (reasons.length > 0) report(`Dropped: ${printable(reasons.join(", "))}`);
  const writes = requests.filter(
    ({ method }) => !READ_ONLY.includes(method),
  ).length;
  if (writes > 0)
    report(`${plural(writes, "write")}, replayed only with --allow-writes`);
  if (urlCredentials.length > 0) {
    report(
      `Warning: URLs contain ${printable(urlCredentials.join(", "))}. This is sent for every account, so remove it from ${target} or the results are wrong.`,
    );
  }
  return 0;
}

async function run(rest: string[], values: Values): Promise<number> {
  if (rest.length > 0) throw new UsageError(`Unexpected "${rest.join(" ")}"`);
  const config = await loadConfig(values.config ?? CONFIG);
  const file = values.requests ?? REQUESTS;
  let requests: StoredRequest[];
  try {
    requests = await readRequests(file);
  } catch (error) {
    if (!missing(error)) throw error;
    throw new Error(
      `No requests at ${file}. Add some with "rolegrid import <capture> --as <account>".`,
    );
  }
  assertReplayable(requests, config);
  const progress = process.stderr.isTTY === true;
  const result = await replay({
    config,
    credentials: resolveCredentials(config.accounts, process.env),
    requests,
    allowWrites: values["allow-writes"] ?? false,
    followRedirects: values["follow-redirects"] ?? false,
    version: await readVersion(),
    send: createSender(config),
    onRow: (done, total) => {
      if (progress)
        process.stderr.write(
          `\r${done}/${total} requests${done === total ? "\r\x1b[K" : ""}`,
        );
    },
  });
  process.stdout.write(
    values.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : renderGrid(
          result,
          paint,
          process.stdout.columns ?? (Number(process.env.COLUMNS) || 120),
        ),
  );
  say(`Saved ${await saveRun(values.runs ?? RUNS, result)}`);
  const count = totals(result);
  if (count.fail > 0 || (values.strict && count.unmarked > 0)) return 1;
  return count.inconclusive > 0 ? 2 : 0;
}

async function lastRuns(values: Values, count: number): Promise<string[]> {
  const directory = values.runs ?? RUNS;
  const files = (await listRuns(directory)).slice(-count);
  if (files.length < count) {
    throw new Error(
      `Found ${plural(files.length, "saved run")} in ${directory}, need ${count}`,
    );
  }
  return files;
}

async function diff(rest: string[], values: Values): Promise<number> {
  if (rest.length > 2) throw new UsageError("diff compares two runs");
  const files =
    rest.length === 2
      ? rest
      : [...rest, ...(await lastRuns(values, 2 - rest.length))];
  const [before, after] = await Promise.all(files.map(loadRun));
  if (!before || !after) throw new UsageError("diff compares two runs");
  const changes = diffRuns(before, after);
  process.stdout.write(
    values.json
      ? `${JSON.stringify(changes, null, 2)}\n`
      : renderDiff(changes, paint),
  );
  return changes.length > 0 ? 1 : 0;
}

async function report(rest: string[], values: Values): Promise<number> {
  if (rest.length > 1) throw new UsageError("report takes one run");
  const file = rest[0] ?? (await lastRuns(values, 1))[0];
  const html = renderHtml(await loadRun(file as string));
  const target = values.out ?? REPORT;
  if (target === "-") {
    process.stdout.write(html);
  } else {
    await writeFile(target, html, { mode: 0o600 });
    process.stdout.write(`Wrote ${target}\n`);
  }
  return 0;
}

async function main(): Promise<number> {
  const { command, rest, values } = parseCommandLine(process.argv.slice(2));
  switch (command) {
    case "init":
      return init(rest, values);
    case "import":
      return importCapture(rest, values);
    case "run":
      return run(rest, values);
    case "diff":
      return diff(rest, values);
    case "report":
      return report(rest, values);
    case "version":
      process.stdout.write(`${await readVersion()}\n`);
      return 0;
    default:
      process.stdout.write(HELP);
      return 0;
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  const { message, code } = error as NodeJS.ErrnoException;
  say(`rolegrid: ${message}`);
  if (
    error instanceof UsageError ||
    code?.startsWith("ERR_PARSE_ARGS") === true
  ) {
    say('Run "rolegrid --help" for usage.');
  }
  process.exitCode = 2;
}
