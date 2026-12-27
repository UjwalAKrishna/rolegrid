import { ANONYMOUS, type Config, type ExpectRule } from "./config.ts";
import { hostAllowed } from "./hosts.ts";
import type { StoredRequest } from "./requests.ts";
import type { Answer } from "./send.ts";

/**
 * - baseline: the account the request was captured with, and it worked
 * - same / different: a successful answer with the baseline's content, or with other content
 * - accepted: a successful answer to a write; its content is not compared
 * - denied: no access
 * - error: nothing can be concluded from the answer
 */
export type Outcome =
  "baseline" | "same" | "different" | "accepted" | "denied" | "error";
export type Expectation = "allow" | "separate" | "deny";
export type Verdict = "pass" | "fail" | "unmarked" | "inconclusive";

/** The first matching rule decides. Whoever it does not name is expected to be denied. */
export function expectation(
  rules: readonly ExpectRule[],
  request: StoredRequest,
  account: string,
): Expectation | null {
  const rule = rules.find(
    ({ method, host, path }) =>
      (method === null || method === request.method) &&
      (host === null || hostAllowed([host], request.url)) &&
      path.test(request.url.pathname),
  );
  if (!rule) return null;
  const covers = (names: string[]) =>
    names.some(
      (name) =>
        name === "*" ||
        name === account ||
        (name === "users" && account !== ANONYMOUS) ||
        (name === "owner" && account === request.as),
    );
  if (covers(rule.allow)) return "allow";
  return covers(rule.separate) ? "separate" : "deny";
}

const LOGIN_SEGMENT =
  /^(?:log[-_]?[io]n|sign[-_]?in|sso|auth|authenticate|session)$/i;

function isLogin(location: string, base: URL): boolean {
  try {
    return new URL(location, base).pathname
      .split("/")
      .some((part) => LOGIN_SEGMENT.test(part));
  } catch {
    return false;
  }
}

export type Kind = "success" | "redirect" | "denied" | "error";

/** Reads an answer on its own, before it is compared with the baseline. */
export function classify(
  answer: Answer,
  url: URL,
  denied: Config["denied"],
): Kind {
  const { status, location } = answer;
  if (denied.status.includes(status)) return "denied";
  if (status >= 500 || status < 200 || [408, 425, 429].includes(status))
    return "error";
  if (status >= 400) return "denied";
  if (status >= 300) {
    if (location === null) return status === 304 ? "error" : "redirect";
    const login =
      isLogin(location, url) ||
      denied.location.some((part) => location.includes(part));
    return login ? "denied" : "redirect";
  }
  const start = denied.body.length > 0 ? answer.body.toString("utf8") : "";
  return denied.body.some((part) => start.includes(part))
    ? "denied"
    : "success";
}

export interface Observation {
  outcome: Outcome;
  /** Whether the request worked for the account it was captured with. */
  baselineWorked: boolean;
  /** False when there was no stable content to compare. */
  comparable: boolean;
}

/** An answer that proves nothing is inconclusive, so it can never look like a pass. */
export function judge(
  expected: Expectation | null,
  seen: Observation,
): Verdict {
  const { outcome, baselineWorked, comparable } = seen;
  if (outcome === "error") return "inconclusive";
  if (outcome === "denied" && !baselineWorked) return "inconclusive";
  if (expected === null) return "unmarked";
  if (expected === "deny") return outcome === "denied" ? "pass" : "fail";
  if (outcome === "denied") return "fail";
  if (expected === "allow" || outcome === "baseline") return "pass";
  if (outcome === "accepted" || !comparable) return "inconclusive";
  return outcome === "same" ? "fail" : "pass";
}
