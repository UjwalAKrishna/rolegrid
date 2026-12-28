import { Comparer } from "./compare.ts";
import {
  type AccountCheck,
  ANONYMOUS,
  type Config,
  type Credentials,
} from "./config.ts";
import { hostAllowed } from "./hosts.ts";
import {
  isSignOut,
  looksLikeCredential,
  READ_ONLY,
  redactUrl,
  requestId,
  type StoredRequest,
} from "./requests.ts";
import { type Answer, BODY_LIMIT, type Outgoing, type Send } from "./send.ts";
import {
  classify,
  type Expectation,
  expectation,
  judge,
  type Kind,
  type Outcome,
  type Verdict,
} from "./verdict.ts";

/** One redirect that was met with --follow-redirects. */
export interface Hop {
  status: number;
  /** Without the query, which can hold a token. */
  to: string;
  /** Why it was not followed, or null if it was. */
  stopped: string | null;
}

export interface Cell {
  status: number | null;
  outcome: Outcome;
  expected: Expectation | null;
  verdict: Verdict;
  bytes: number;
  ms: number;
  note: string | null;
  /** Where the content differs from the baseline, at most 20 places. */
  differences: string[];
  redirects?: Hop[];
}

export interface Row {
  id: string;
  as: string;
  method: string;
  url: string;
  ignored: string[];
  cells: Record<string, Cell>;
}

export interface Run {
  format: 1;
  version: string;
  engagement: string;
  startedAt: string;
  finishedAt: string;
  accounts: string[];
  sent: number;
  skippedWrites: number;
  warnings: string[];
  /** How often the session of an account ended during the run and was renewed. */
  renewals?: Record<string, number>;
  rows: Row[];
}

export interface ReplayOptions {
  config: Config;
  credentials: Credentials[];
  requests: StoredRequest[];
  allowWrites: boolean;
  /** Follow redirects of read-only requests, to listed hosts only. */
  followRedirects?: boolean;
  version: string;
  send: Send;
  onRow?: (done: number, total: number) => void;
}

/** `signedOut` says why an answer is worth nothing: it came from a session that had ended. */
type Attempt =
  (Reached & { signedOut?: string }) | { failed: string; hops: Hop[] };

/** The last answer of a chain of redirects, and where it came from. */
type Reached = Answer & { url: URL; hops: Hop[] };

const MAX_DIFFERENCES = 20;
const MAX_REDIRECTS = 10;
/** Answers that a write earns because an earlier account already changed the thing. */
const GONE = [404, 409, 410, 412];

export async function replay(options: ReplayOptions): Promise<Run> {
  const { config, credentials, allowWrites } = options;
  const startedAt = new Date().toISOString();
  let sent = 0;
  const send: Send = (request) => {
    sent++;
    return options.send(request);
  };
  const everyone: Credentials[] = [
    ...credentials,
    { name: ANONYMOUS, headers: {} },
  ];

  const attempt = async (
    request: StoredRequest,
    account: Credentials,
  ): Promise<Attempt> => {
    const { session } = account;
    let hops: Hop[] = [];
    const once = async (): Promise<Reached> => {
      hops = [];
      const headers = withCredentials(
        request.headers,
        account,
        config.accounts.flatMap((entry) => Object.keys(entry.headers)),
      );
      let outgoing: Outgoing = { ...request, headers };
      for (let ms = 0; ; ) {
        const answer = await send(outgoing);
        ms += answer.ms;
        const { url } = outgoing;
        const reached = { ...answer, ms, url, hops };
        if (!options.followRedirects || !READ_ONLY.includes(request.method)) {
          return reached;
        }
        // A redirect to a sign-in page is a refusal. The page behind it would look like access.
        const refused =
          session?.isLoggedOut(answer) ||
          classify(answer, url, config.denied) === "denied";
        const next = nextHop(answer, url, config, refused);
        if (!next) return reached;
        hops.push(next.hop);
        if (next.hop.stopped !== null) return reached;
        if (hops.length > MAX_REDIRECTS) {
          throw new Error(`more than ${MAX_REDIRECTS} redirects`);
        }
        // Only 307 and 308 repeat the body.
        const body = [307, 308].includes(answer.status) ? outgoing.body : null;
        outgoing = { ...outgoing, url: next.url, body };
      }
    };
    try {
      const answer = await once();
      if (!session?.isLoggedOut(answer)) {
        session?.worked();
        return answer;
      }
      const problem = await session.refresh(send);
      if (problem) {
        return {
          ...answer,
          signedOut: `the account was signed out and could not be signed in again (${problem})`,
        };
      }
      session.renewals++;
      const again = await once();
      if (!session.isLoggedOut(again)) {
        session.worked();
        return again;
      }
      const signedOut = "the account still looks signed out after a refresh";
      session.failed(signedOut);
      return { ...again, signedOut };
    } catch (error) {
      return {
        failed: (error as Error).message || "the connection failed",
        hops,
      };
    }
  };

  const runnable = options.requests.filter(
    ({ method }) => allowWrites || READ_ONLY.includes(method),
  );
  if (runnable.length === 0) {
    throw new Error(
      options.requests.length === 0
        ? "There are no requests to replay"
        : "Every request is a write. Nothing was sent; see --allow-writes",
    );
  }

  for (const { name, session } of credentials) {
    const problem = await session?.refresh(send);
    if (problem) {
      throw new Error(
        `Could not sign in ${name}: ${session?.mask(problem)}. No request was replayed.`,
      );
    }
    session?.worked();
  }
  assertDistinct(credentials);

  const checks = config.accounts.filter(({ check }) => check !== null);
  for (const { name, check } of checks) {
    const problem = await signedIn(
      check as AccountCheck,
      account(name),
      config,
      send,
    );
    if (problem)
      throw new Error(
        `The check for ${name} failed: ${problem}. Nothing else was sent.`,
      );
    if (
      !(await signedIn(check as AccountCheck, account(ANONYMOUS), config, send))
    ) {
      throw new Error(
        `The check for ${name} also passes without credentials, so it proves nothing. Choose a page that needs a sign-in, or text that only ${name} sees.`,
      );
    }
  }

  const rows: Row[] = [];
  for (const request of runnable) {
    const isRead = READ_ONLY.includes(request.method);
    rows.push(await (isRead ? replayRead(request) : replayWrite(request)));
    options.onRow?.(rows.length, runnable.length);
  }

  const warnings: string[] = credentials
    .filter(({ session }) => session?.gaveUp)
    .map(({ name, session }) => `${name}: ${session?.gaveUp}.`);
  for (const { name, check } of config.accounts) {
    if (check) {
      const problem = await signedIn(check, account(name), config, send);
      if (!problem) continue;
      warnings.push(
        `${name} was signed out during the run (${problem}); its denied results prove nothing.`,
      );
      for (const row of rows) {
        const cell = row.cells[name];
        if (cell?.outcome !== "denied") continue;
        cell.verdict = "inconclusive";
        cell.note = "the account was signed out during the run";
      }
    } else if (
      rows.every((row) =>
        ["denied", "error"].includes(row.cells[name]?.outcome ?? ""),
      )
    ) {
      warnings.push(
        `${name} got nothing at all. Its session may have expired; add a "check" to be sure.`,
      );
      for (const row of rows) {
        const cell = row.cells[name];
        if (cell?.verdict !== "pass") continue;
        cell.verdict = "inconclusive";
        cell.note =
          "the account got nothing at all, so its session may have expired";
      }
    }
  }

  const renewals = credentials
    .filter(({ session }) => session?.renewals)
    .map(({ name, session }) => [name, session?.renewals]);
  const run: Run = {
    format: 1,
    version: options.version,
    engagement: config.engagement,
    startedAt,
    finishedAt: new Date().toISOString(),
    accounts: everyone.map(({ name }) => name),
    sent,
    skippedWrites: options.requests.length - runnable.length,
    warnings,
    ...(renewals.length > 0 && { renewals: Object.fromEntries(renewals) }),
    rows,
  };
  return withoutSecrets(run, credentials);

  function account(name: string): Credentials {
    const found = everyone.find((entry) => entry.name === name);
    if (!found) throw new Error(`"${name}" is not an account`);
    return found;
  }

  function toRow(
    request: StoredRequest,
    ignored: string[],
    cells: Map<string, Cell>,
    answers: Iterable<[string, Attempt]>,
  ): Row {
    for (const [name, answer] of answers) {
      const cell = cells.get(name);
      if (!cell || "failed" in answer || !answer.signedOut) continue;
      cell.verdict = "inconclusive";
      cell.note = answer.signedOut;
    }
    return {
      id: requestId(request),
      as: request.as,
      method: request.method,
      url: redactUrl(request.url),
      ignored,
      cells: Object.fromEntries(
        everyone.map(({ name }) => [name, cells.get(name) as Cell]),
      ),
    };
  }

  function kindOf(answer: Attempt): Kind {
    if ("failed" in answer) return "error";
    // A sign-in page with status 200 is not a success.
    if (answer.signedOut) return "denied";
    return classify(answer, answer.url, config.denied);
  }

  /**
   * The baseline goes first and last. A clock or counter that moved between the baseline and any
   * other answer has then also moved between the two baseline answers, so it is known to change.
   */
  async function replayRead(request: StoredRequest): Promise<Row> {
    const owner = account(request.as);
    const first = await attempt(request, owner);
    const others = new Map<string, Attempt>();
    for (const other of everyone) {
      if (other !== owner)
        others.set(other.name, await attempt(request, other));
    }
    const second = await attempt(request, owner);

    const kinds = [kindOf(first), kindOf(second)];
    const worked =
      !("failed" in first) &&
      !("failed" in second) &&
      first.status === second.status &&
      kinds.every((kind) => kind === "success" || kind === "redirect");
    const comparer = worked
      ? new Comparer(
          comparableBody(first),
          comparableBody(second),
          config.ignore,
        )
      : null;

    const cells = new Map<string, Cell>();
    const judged = (
      name: string,
      answer: Attempt,
      outcome: Outcome,
      extra: Partial<Cell> = {},
      comparable = true,
    ) => {
      const expected = expectation(config.expect, request, name);
      cells.set(name, {
        ...describe(answer),
        outcome,
        expected,
        verdict: judge(expected, {
          outcome,
          baselineWorked: worked,
          comparable,
        }),
        ...extra,
      });
    };

    if (worked) {
      judged(owner.name, first, "baseline");
    } else {
      const bad =
        kinds[0] === "success" || kinds[0] === "redirect" ? second : first;
      const kind = kindOf(bad);
      judged(owner.name, bad, kind === "denied" ? "denied" : "error", {
        // The owner being refused is a result of its own when that is what was expected.
        ...(kind === "denied" &&
          kinds[0] === kinds[1] &&
          expectation(config.expect, request, owner.name) === "deny" && {
            verdict: "pass",
          }),
        note:
          "failed" in bad
            ? bad.failed
            : "the request does not work for the account it was captured with",
      });
    }

    for (const [name, answer] of others) {
      const kind = kindOf(answer);
      if ("failed" in answer || kind === "error" || kind === "denied") {
        judged(name, answer, kind === "denied" ? "denied" : "error");
      } else if (!comparer || "failed" in first) {
        judged(
          name,
          answer,
          "different",
          { note: "there is no baseline to compare with" },
          false,
        );
      } else if (answer.truncated || first.truncated) {
        judged(
          name,
          answer,
          "different",
          {
            note: `not compared, larger than ${BODY_LIMIT / 1024 / 1024} MiB`,
          },
          false,
        );
      } else if (answer.status !== first.status) {
        // A redirect where the baseline got content is not the content.
        const outcome =
          kind === "redirect" && kinds[0] === "success"
            ? "denied"
            : "different";
        judged(name, answer, outcome, { differences: ["the status"] });
      } else {
        const { same, comparable, differences } = comparer.compare(
          comparableBody(answer),
        );
        // Sent somewhere else, where the account in the capture got its answer directly.
        const away =
          answer.hops.some(({ stopped }) => stopped === null) &&
          first.hops.length === 0;
        judged(
          name,
          answer,
          same ? "same" : away ? "denied" : "different",
          {
            differences: differences.slice(0, MAX_DIFFERENCES),
            ...(!comparable && {
              note: "there is no stable content to compare",
              // It may still be the same thing at another address.
              ...(away && { verdict: "inconclusive" as const }),
            }),
          },
          comparable,
        );
      }
    }
    return toRow(request, comparer?.learned ?? [], cells, [
      [owner.name, first],
      [owner.name, second],
      ...others,
    ]);
  }

  /** Each account sends a write once, the owner last, so that the others find the thing in place. */
  async function replayWrite(request: StoredRequest): Promise<Row> {
    const owner = account(request.as);
    const answers = new Map<string, Attempt>();
    for (const other of [
      ...everyone.filter((entry) => entry !== owner).reverse(),
      owner,
    ]) {
      answers.set(other.name, await attempt(request, other));
    }
    const succeeded = (name: string) => {
      const answer = answers.get(name);
      return answer && ["success", "redirect"].includes(kindOf(answer));
    };
    const cells = new Map<string, Cell>();
    let changedBy: string | null = null;
    for (const [name, answer] of answers) {
      const kind = kindOf(answer);
      const outcome: Outcome = succeeded(name)
        ? name === owner.name
          ? "baseline"
          : "accepted"
        : kind === "denied"
          ? "denied"
          : "error";
      const expected = expectation(config.expect, request, name);
      const gone =
        changedBy !== null &&
        !("failed" in answer) &&
        GONE.includes(answer.status);
      const baselineWorked = !gone && [...answers.keys()].some(succeeded);
      cells.set(name, {
        ...describe(answer),
        outcome,
        expected,
        verdict: judge(expected, {
          outcome,
          baselineWorked,
          comparable: false,
        }),
        ...(outcome === "denied" &&
          gone && { note: `${changedBy} may already have changed it` }),
      });
      if (changedBy === null && succeeded(name)) changedBy = name;
    }
    return toRow(request, [], cells, answers);
  }
}

function describe(
  answer: Attempt,
): Omit<Cell, "outcome" | "expected" | "verdict"> {
  const redirects = answer.hops.length > 0 ? { redirects: answer.hops } : {};
  return "failed" in answer
    ? {
        status: null,
        bytes: 0,
        ms: 0,
        note: answer.failed,
        differences: [],
        ...redirects,
      }
    : {
        status: answer.status,
        bytes: answer.body.length,
        ms: answer.ms,
        note: answer.location === null ? null : redirectNote(answer.location),
        differences: [],
        ...redirects,
      };
}

/** Without the query and user name, which can hold a token or a password. */
const withoutQuery = (location: string) =>
  location
    .replace(/[?#].*$/s, "")
    .replace(/^([a-z][a-z\d+.-]*:)?\/\/[^/]*@/i, "$1//")
    .slice(0, 200);

const redirectNote = (location: string) =>
  `redirects to ${withoutQuery(location)}`;

/** Where a redirect leads and whether to go there. Undefined if the answer is not a redirect. */
function nextHop(
  { status, location }: Answer,
  from: URL,
  { hosts }: Config,
  refused: boolean,
): { hop: Hop; url: URL } | undefined {
  if (![301, 302, 303, 307, 308].includes(status) || location === null) {
    return undefined;
  }
  const hop = (to: string, stopped: string | null): Hop => ({
    status,
    to: withoutQuery(to),
    stopped,
  });
  let url: URL;
  try {
    url = new URL(location, from);
  } catch {
    return { hop: hop(location, "not a URL"), url: from };
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  const stopped = !hostAllowed(hosts, url)
    ? 'not in "hosts"'
    : refused
      ? "counts as a refusal"
      : isSignOut(url)
        ? "signs out"
        : null;
  return { hop: hop(url.href, stopped), url };
}

/** A redirect is its target; everything else is its body. */
const comparableBody = (answer: Answer) =>
  answer.status >= 300 && answer.location !== null
    ? Buffer.from(answer.location.replace(/(?=[?&/])/g, "\n"))
    : answer.body;

/** The request with the credentials of one account, and with no other credentials. */
function withCredentials(
  headers: Record<string, string>,
  account: Credentials,
  accountHeaders: readonly string[],
): Record<string, string> {
  const managed = new Set(accountHeaders.map((name) => name.toLowerCase()));
  const kept = Object.entries(headers).filter(
    ([name]) => !managed.has(name.toLowerCase()) && !looksLikeCredential(name),
  );
  return { ...Object.fromEntries(kept), ...account.headers };
}

/** Accounts that sign in with different passwords can still get the same session. */
function assertDistinct(credentials: readonly Credentials[]): void {
  const seen = new Map<string, string>();
  for (const { name, headers } of credentials) {
    const sent = Object.entries(headers)
      .map(([header, value]) => `${header.toLowerCase()}: ${value}`)
      .sort()
      .join("\n");
    const twin = seen.get(sent);
    if (twin) {
      throw new Error(
        `Accounts ${twin} and ${name} have the same credentials. No request was replayed.`,
      );
    }
    seen.set(sent, name);
  }
}

/** Masks refresh credentials and captured tokens in the parts of a run that quote an answer. */
function withoutSecrets(run: Run, credentials: readonly Credentials[]): Run {
  const mask = (text: string) =>
    credentials.reduce(
      (masked, { session }) => session?.mask(masked) ?? masked,
      text,
    );
  return {
    ...run,
    warnings: run.warnings.map(mask),
    rows: run.rows.map((row) => ({
      ...row,
      ignored: row.ignored.map(mask),
      cells: Object.fromEntries(
        Object.entries(row.cells).map(([name, cell]) => [
          name,
          {
            ...cell,
            note: cell.note === null ? null : mask(cell.note),
            differences: cell.differences.map(mask),
            ...(cell.redirects && {
              redirects: cell.redirects.map((hop) => ({
                ...hop,
                to: mask(hop.to),
              })),
            }),
          },
        ]),
      ),
    })),
  };
}

/** Returns why the check failed, or null when it passed. */
async function signedIn(
  check: AccountCheck,
  account: Credentials,
  config: Config,
  send: Send,
): Promise<string | null> {
  let answer: Answer;
  try {
    answer = await send({
      method: "GET",
      url: check.url,
      headers: account.headers,
      body: null,
    });
  } catch (error) {
    return (error as Error).message;
  }
  if (check.status !== null) {
    if (answer.status !== check.status)
      return `it answered ${answer.status}, not ${check.status}`;
  } else if (classify(answer, check.url, config.denied) !== "success") {
    return `it answered ${answer.status}`;
  }
  if (
    check.body !== null &&
    !answer.body.toString("utf8").includes(check.body)
  ) {
    return "the answer does not contain the expected text";
  }
  return null;
}
