import type { Answer, Outgoing, Send } from "./send.ts";
import { headers } from "./validate.ts";

/** What an answer looks like when the session has ended. Any match counts. */
export interface AnswerPattern {
  status: number[];
  body: string[];
  location: string[];
}

export type BodyTemplate =
  | { kind: "text"; value: string }
  | { kind: "form"; value: Record<string, string> }
  | { kind: "json"; value: unknown };

/** A request that signs an account in, with `${NAME}` placeholders as written in the file. */
export interface Refresh {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: BodyTemplate | null;
  /** Placeholder name to "json:<path>", "header:<name>" or "cookie:<name>". */
  capture: Record<string, string>;
}

const CAPTURED = /\{\{(\w+)\}\}/g;
/** Then the account is left alone for the rest of the run, so that it is not locked. */
const MAX_FAILURES = 3;
/** Shorter values are not masked, because that would garble the report. */
const SHORTEST_SECRET = 4;

export const placeholders = (template: string): string[] =>
  [...template.matchAll(CAPTURED)].map((match) => match[1] ?? "");

export function matches(pattern: AnswerPattern, answer: Answer): boolean {
  const { status, location } = answer;
  const body = pattern.body.length > 0 ? answer.body.toString("utf8") : "";
  return (
    pattern.status.includes(status) ||
    (status >= 300 &&
      status < 400 &&
      location !== null &&
      pattern.location.some((part) => location.includes(part))) ||
    pattern.body.some((part) => body.includes(part))
  );
}

function jsonValue(body: string, path: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : undefined;
}

function read(answer: Answer, source: string): string | undefined {
  const at = source.indexOf(":");
  const name = source.slice(at + 1);
  switch (source.slice(0, at)) {
    case "json":
      return jsonValue(answer.body.toString("utf8"), name);
    case "header": {
      const value = answer.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    }
    default:
      return answer.headers["set-cookie"]
        ?.map((cookie) => /^\s*([^=;\s]+)=([^;]*)/.exec(cookie))
        .findLast((match) => match?.[1] === name)?.[2];
  }
}

export interface SessionOptions {
  loggedOut: AnswerPattern;
  /** Ready to send. */
  request: Outgoing;
  capture: Record<string, string>;
  /** The account's headers, with `{{name}}` where a captured value goes. */
  template: Record<string, string>;
  /** Values that must not reach a saved run. */
  secrets: string[];
}

/** Keeps one account signed in. `headers` are its current credentials. */
export class Session {
  readonly #options: SessionOptions;
  readonly #secrets: Set<string>;
  #headers: Record<string, string> = {};
  #failures = 0;
  #gaveUp: string | null = null;
  /** How often a session that had ended was renewed. */
  renewals = 0;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#secrets = new Set(options.secrets);
  }

  get headers(): Record<string, string> {
    return this.#headers;
  }

  /** Set once no more refresh requests are sent. */
  get gaveUp(): string | null {
    return this.#gaveUp;
  }

  isLoggedOut(answer: Answer): boolean {
    return matches(this.#options.loggedOut, answer);
  }

  /** Sends the refresh request. Returns what went wrong, or null. */
  async refresh(send: Send): Promise<string | null> {
    if (this.#gaveUp) return this.#gaveUp;
    let problem: string | null;
    try {
      problem = this.#accept(await send(this.#options.request));
    } catch (error) {
      problem = (error as Error).message || "the connection failed";
    }
    if (problem) this.failed(problem);
    return problem;
  }

  worked(): void {
    this.#failures = 0;
  }

  failed(problem: string): void {
    this.#failures++;
    if (this.#failures >= MAX_FAILURES) {
      this.#gaveUp = `no more refresh requests after ${MAX_FAILURES} failures in a row, the last one: ${problem}`;
    }
  }

  mask(text: string): string {
    let result = text;
    // Longest first, in case one secret contains another.
    for (const secret of [...this.#secrets].sort(
      (a, b) => b.length - a.length,
    )) {
      if (secret.length < SHORTEST_SECRET) continue;
      result = result
        .replaceAll(secret, "[redacted]")
        .replaceAll(encodeURIComponent(secret), "[redacted]");
    }
    return result;
  }

  #accept(answer: Answer): string | null {
    const values = new Map<string, string>();
    for (const [name, source] of Object.entries(this.#options.capture)) {
      const value = read(answer, source);
      if (!value) continue;
      values.set(name, value);
      this.#secrets.add(value);
    }
    if (answer.status >= 400) {
      return `the refresh request answered ${answer.status}`;
    }
    if (this.isLoggedOut(answer)) {
      return "the answer to the refresh request looks signed out itself";
    }
    for (const [name, source] of Object.entries(this.#options.capture)) {
      if (!values.has(name)) {
        return `the answer to the refresh request has no ${source}`;
      }
    }
    const filled = Object.entries(this.#options.template).map(
      ([header, template]) => [
        header,
        template.replace(CAPTURED, (_, name: string) => values.get(name) ?? ""),
      ],
    );
    try {
      this.#headers = headers(Object.fromEntries(filled), "a header");
    } catch {
      return "a value from the refresh request cannot be used in a header";
    }
    return null;
  }
}
