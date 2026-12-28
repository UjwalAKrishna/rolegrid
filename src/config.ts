import { readFile } from "node:fs/promises";
import { type HostRule, hostAllowed, parseHostRule } from "./hosts.ts";
import {
  type AnswerPattern,
  type BodyTemplate,
  placeholders,
  type Refresh,
  Session,
} from "./session.ts";
import {
  headers,
  type Json,
  list,
  object,
  parseJson,
  text,
} from "./validate.ts";

export const ANONYMOUS = "anonymous";
/** Names with a meaning in expectation rules, so no account can use them. */
const GROUPS = ["owner", "users", "*"];

export interface AccountCheck {
  url: URL;
  status: number | null;
  body: string | null;
}

export interface Account {
  name: string;
  /** With `${NAME}` placeholders, as written in the file. */
  headers: Record<string, string>;
  check: AccountCheck | null;
  /** How to notice that the session has ended, and how to start a new one. */
  renewal: { loggedOut: AnswerPattern; refresh: Refresh } | null;
}

export interface ExpectRule {
  method: string | null;
  host: HostRule | null;
  path: RegExp;
  allow: string[];
  separate: string[];
}

export interface Config {
  engagement: string;
  hosts: HostRule[];
  accounts: Account[];
  expect: ExpectRule[];
  denied: AnswerPattern;
  /** JSON paths such as `$.items[*].viewedAt` that are never compared. */
  ignore: string[];
  requestsPerSecond: number;
  invalidCertificates: HostRule[];
}

/** `*` matches within one path segment and `**` across segments; `/api/**` also matches `/api`. */
export function pathPattern(pattern: string): RegExp {
  const source = pattern
    .split(/(\/\*\*$|\*\*|\*)/)
    .map((part) => {
      if (part === "/**") return "(?:/.*)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`);
}

const hostRule = (value: unknown, where: string) =>
  parseHostRule(text(value, where), where);

function statusCode(value: unknown, where: string): number {
  if (!Number.isInteger(value) || Number(value) < 100 || Number(value) > 599) {
    throw new Error(`${where} must be an HTTP status code`);
  }
  return Number(value);
}

function listedUrl(value: unknown, where: string, hosts: HostRule[]): URL {
  let url: URL;
  try {
    url = new URL(text(value, where));
  } catch {
    throw new Error(`${where} must be a full URL`);
  }
  if (!hostAllowed(hosts, url)) {
    throw new Error(`${where} is on ${url.host}, which is not in "hosts"`);
  }
  return url;
}

function answerPattern(value: unknown, where: string): AnswerPattern {
  const raw = object(value, where, ["status", "body", "location"]);
  return {
    status: list(raw.status, `${where}.status`, statusCode),
    body: list(raw.body, `${where}.body`, text),
    location: list(raw.location, `${where}.location`, text),
  };
}

function refreshBody(raw: Json, where: string): BodyTemplate | null {
  const given = ["body", "form", "json"].filter(
    (key) => raw[key] !== undefined,
  );
  if (given.length > 1) {
    throw new Error(`${where} has ${given.join(" and ")}; use one of them`);
  }
  if (raw.body !== undefined) {
    return { kind: "text", value: text(raw.body, `${where}.body`) };
  }
  if (raw.form !== undefined) {
    const value: Record<string, string> = {};
    for (const [name, entry] of Object.entries(
      object(raw.form, `${where}.form`),
    )) {
      if (typeof entry !== "string") {
        throw new Error(`${where}.form.${name} must be a string`);
      }
      value[name] = entry;
    }
    return { kind: "form", value };
  }
  return raw.json === undefined ? null : { kind: "json", value: raw.json };
}

function parseRefresh(
  value: unknown,
  where: string,
  hosts: HostRule[],
): Refresh {
  const raw = object(value, where, [
    "method",
    "url",
    "headers",
    "body",
    "form",
    "json",
    "capture",
  ]);
  const url = listedUrl(raw.url, `${where}.url`, hosts);
  if (url.username || url.password) {
    throw new Error(`${where}.url must not contain credentials`);
  }
  const method = text(raw.method ?? "POST", `${where}.method`).toUpperCase();
  if (!/^[A-Z-]+$/.test(method) || method === "CONNECT") {
    throw new Error(`${where}.method is not a usable HTTP method`);
  }
  const capture: Record<string, string> = {};
  for (const [name, source] of Object.entries(
    object(raw.capture ?? {}, `${where}.capture`),
  )) {
    if (!/^\w+$/.test(name)) {
      throw new Error(
        `${where}.capture has the name "${name}"; use letters, digits and "_"`,
      );
    }
    if (
      typeof source !== "string" ||
      !/^(?:json|header|cookie):.+$/.test(source)
    ) {
      throw new Error(
        `${where}.capture.${name} must be "json:<path>", "header:<name>" or "cookie:<name>"`,
      );
    }
    capture[name] = source;
  }
  return {
    method,
    url,
    headers: headers(raw.headers, `${where}.headers`),
    body: refreshBody(raw, where),
    capture,
  };
}

function parseRenewal(
  raw: Json,
  where: string,
  own: Record<string, string>,
  hosts: HostRule[],
): Account["renewal"] {
  const used = Object.values(own).flatMap(placeholders);
  if (raw.refresh === undefined && raw.loggedOut === undefined) {
    if (used.length > 0) {
      throw new Error(`${where} uses {{${used[0]}}} but has no "refresh"`);
    }
    return null;
  }
  if (raw.refresh === undefined || raw.loggedOut === undefined) {
    throw new Error(
      `${where} needs both "loggedOut" and "refresh", or neither`,
    );
  }
  const loggedOut = answerPattern(raw.loggedOut, `${where}.loggedOut`);
  if (Object.values(loggedOut).every((entries) => entries.length === 0)) {
    throw new Error(`${where}.loggedOut needs a status, body or location`);
  }
  const refresh = parseRefresh(raw.refresh, `${where}.refresh`, hosts);
  const captured = Object.keys(refresh.capture);
  const unknown = used.find((name) => !captured.includes(name));
  if (unknown !== undefined) {
    throw new Error(`${where} uses {{${unknown}}}, which is not in "capture"`);
  }
  if (used.length === 0) {
    throw new Error(
      `${where} never uses what the refresh request returns; write {{name}} for a name in "capture" into its headers or cookies`,
    );
  }
  return { loggedOut, refresh };
}

function parseCheck(
  value: unknown,
  where: string,
  hosts: HostRule[],
): AccountCheck {
  const raw = object(value, where, ["url", "status", "body"]);
  return {
    url: listedUrl(raw.url, `${where}.url`, hosts),
    status:
      raw.status === undefined
        ? null
        : statusCode(raw.status, `${where}.status`),
    body: raw.body === undefined ? null : text(raw.body, `${where}.body`),
  };
}

function parseAccount(
  name: string,
  value: unknown,
  hosts: HostRule[],
): Account {
  const where = `accounts.${name}`;
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) {
    throw new Error(
      `"${name}" is not a usable account name; use letters, digits, ".", "_" and "-"`,
    );
  }
  if (name === ANONYMOUS || GROUPS.includes(name)) {
    throw new Error(
      `"${name}" cannot be an account name${name === ANONYMOUS ? "; anonymous requests are always sent" : ""}`,
    );
  }
  const raw = object(value, where, [
    "headers",
    "cookies",
    "check",
    "loggedOut",
    "refresh",
  ]);
  const own = headers(raw.headers, `${where}.headers`);
  const cookies = Object.entries(headers(raw.cookies, `${where}.cookies`));
  if (cookies.length > 0) {
    if (Object.keys(own).some((header) => header.toLowerCase() === "cookie")) {
      throw new Error(
        `${where} sets cookies twice; use "cookies" or a Cookie header`,
      );
    }
    own.Cookie = cookies.map((pair) => pair.join("=")).join("; ");
  }
  if (Object.keys(own).length === 0) {
    throw new Error(
      `${where} needs "headers" or "cookies"; anonymous requests are always sent`,
    );
  }
  return {
    name,
    headers: own,
    check:
      raw.check === undefined
        ? null
        : parseCheck(raw.check, `${where}.check`, hosts),
    renewal: parseRenewal(raw, where, own, hosts),
  };
}

function parseRule(
  value: unknown,
  where: string,
  accounts: Account[],
): ExpectRule {
  const raw = object(value, where, [
    "method",
    "host",
    "path",
    "allow",
    "separate",
  ]);
  const known = [
    ...GROUPS,
    ANONYMOUS,
    ...accounts.map((account) => account.name),
  ];
  const who = (entry: unknown, at: string) => {
    const name = text(entry, at);
    if (!known.includes(name)) {
      throw new Error(
        `${at} names "${name}"; expected one of ${known.join(", ")}`,
      );
    }
    return name;
  };
  const path = text(raw.path, `${where}.path`);
  if (!path.startsWith("/"))
    throw new Error(`${where}.path must start with "/"`);
  if (raw.allow === undefined && raw.separate === undefined) {
    throw new Error(
      `${where} needs "allow" or "separate"; use "allow": [] if nobody may have access`,
    );
  }
  return {
    method:
      raw.method === undefined
        ? null
        : text(raw.method, `${where}.method`).toUpperCase(),
    host: raw.host === undefined ? null : hostRule(raw.host, `${where}.host`),
    path: pathPattern(path),
    allow: list(raw.allow, `${where}.allow`, who),
    separate: list(raw.separate, `${where}.separate`, who),
  };
}

export function parseConfig(value: unknown): Config {
  const raw = object(value, "The configuration", [
    "engagement",
    "hosts",
    "accounts",
    "expect",
    "denied",
    "ignore",
    "requestsPerSecond",
    "allowInvalidCertificates",
  ]);
  const hosts = list(raw.hosts, "hosts", hostRule);
  if (hosts.length === 0) {
    throw new Error(
      '"hosts" must list every host that requests may be sent to',
    );
  }
  const accounts = Object.entries(object(raw.accounts ?? {}, "accounts")).map(
    ([name, account]) => parseAccount(name, account, hosts),
  );
  if (accounts.length === 0)
    throw new Error('"accounts" must define at least one account');
  const rate = raw.requestsPerSecond ?? 10;
  if (typeof rate !== "number" || !(rate > 0)) {
    throw new Error("requestsPerSecond must be a number above 0");
  }
  return {
    engagement: text(raw.engagement, "engagement"),
    hosts,
    accounts,
    expect: list(raw.expect, "expect", (rule, where) =>
      parseRule(rule, where, accounts),
    ),
    denied: answerPattern(raw.denied ?? {}, "denied"),
    ignore: list(raw.ignore, "ignore", (entry, where) => {
      const path = text(entry, where);
      if (!/^\$[.[]/.test(path)) {
        throw new Error(
          `${where} must be a JSON path such as $.items[*].viewedAt`,
        );
      }
      return path;
    }),
    requestsPerSecond: rate,
    invalidCertificates: list(
      raw.allowInvalidCertificates,
      "allowInvalidCertificates",
      hostRule,
    ),
  };
}

export async function loadConfig(file: string): Promise<Config> {
  let source: string;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(
      `No configuration at ${file}. Create one with "rolegrid init <host>".`,
    );
  }
  try {
    return parseConfig(parseJson(source, "The file"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

export interface Credentials {
  name: string;
  readonly headers: Record<string, string>;
  /** Set for an account that signs itself in. Its headers are empty until then. */
  session?: Session;
}

function requestBody(
  template: BodyTemplate | null,
  fill: (value: string) => string,
): { type: string | null; body: Buffer | null } {
  switch (template?.kind) {
    case "text":
      return { type: null, body: Buffer.from(fill(template.value)) };
    case "form": {
      const form = new URLSearchParams(
        Object.entries(template.value).map(([name, value]) => [
          name,
          fill(value),
        ]),
      );
      return {
        type: "application/x-www-form-urlencoded",
        body: Buffer.from(form.toString()),
      };
    }
    case "json": {
      const json = JSON.stringify(template.value, (_, value: unknown) =>
        typeof value === "string" ? fill(value) : value,
      );
      return { type: "application/json", body: Buffer.from(json) };
    }
    default:
      return { type: null, body: null };
  }
}

/** Fills `${NAME}` placeholders. Two accounts that send the same credentials would hide every mistake. */
export function resolveCredentials(
  accounts: readonly Account[],
  env: NodeJS.ProcessEnv,
): Credentials[] {
  const seen = new Map<string, string>();
  return accounts.map(({ name, headers: own, renewal }) => {
    const where = `accounts.${name}`;
    const secrets: string[] = [];
    const fill = (value: string) =>
      value.replace(/\$\{(\w+)\}/g, (_, variable: string) => {
        const content = env[variable];
        if (!content) {
          throw new Error(
            `${where} needs the environment variable ${variable}`,
          );
        }
        secrets.push(content);
        return content;
      });
    const fillAll = (values: Record<string, string>, at: string) =>
      headers(
        Object.fromEntries(
          Object.entries(values).map(([key, value]) => [key, fill(value)]),
        ),
        at,
      );
    const result = fillAll(own, where);
    const { type, body } = requestBody(renewal?.refresh.body ?? null, fill);
    const refreshHeaders = fillAll(
      renewal?.refresh.headers ?? {},
      `${where}.refresh.headers`,
    );
    const typed = Object.keys(refreshHeaders).some(
      (header) => header.toLowerCase() === "content-type",
    );
    if (type && !typed) refreshHeaders["Content-Type"] = type;

    const lower = (values: Record<string, string>) =>
      Object.entries(values)
        .map(([header, value]) => [header.toLowerCase(), value])
        .sort();
    const fingerprint = JSON.stringify([
      lower(result),
      lower(refreshHeaders),
      renewal?.refresh.url.href,
      body?.toString("base64"),
    ]);
    const twin = seen.get(fingerprint);
    if (twin)
      throw new Error(`Accounts ${twin} and ${name} have the same credentials`);
    seen.set(fingerprint, name);
    if (!renewal) return { name, headers: result };
    const { method, url, capture } = renewal.refresh;
    const session = new Session({
      loggedOut: renewal.loggedOut,
      request: { method, url, headers: refreshHeaders, body },
      capture,
      template: result,
      secrets,
    });
    return {
      name,
      session,
      get headers() {
        return session.headers;
      },
    };
  });
}
