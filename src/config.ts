import { readFile } from "node:fs/promises";
import { type HostRule, hostAllowed, parseHostRule } from "./hosts.ts";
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
  denied: { status: number[]; body: string[]; location: string[] };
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

function parseCheck(
  value: unknown,
  where: string,
  hosts: HostRule[],
): AccountCheck {
  const raw = object(value, where, ["url", "status", "body"]);
  let url: URL;
  try {
    url = new URL(text(raw.url, `${where}.url`));
  } catch {
    throw new Error(`${where}.url must be a full URL`);
  }
  if (!hostAllowed(hosts, url)) {
    throw new Error(`${where}.url is on ${url.host}, which is not in "hosts"`);
  }
  return {
    url,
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
  const raw = object(value, where, ["headers", "cookies", "check"]);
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
  const denied: Json = object(raw.denied ?? {}, "denied", [
    "status",
    "body",
    "location",
  ]);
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
    denied: {
      status: list(denied.status, "denied.status", statusCode),
      body: list(denied.body, "denied.body", text),
      location: list(denied.location, "denied.location", text),
    },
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
  headers: Record<string, string>;
}

/** Fills `${NAME}` placeholders. Two accounts that send the same credentials would hide every mistake. */
export function resolveCredentials(
  accounts: readonly Account[],
  env: NodeJS.ProcessEnv,
): Credentials[] {
  const seen = new Map<string, string>();
  return accounts.map((account) => {
    const filled = Object.entries(account.headers).map(([name, value]) => [
      name,
      value.replace(/\$\{(\w+)\}/g, (_, variable: string) => {
        const content = env[variable];
        if (!content) {
          throw new Error(
            `accounts.${account.name} needs the environment variable ${variable}`,
          );
        }
        return content;
      }),
    ]);
    const result = headers(
      Object.fromEntries(filled),
      `accounts.${account.name}`,
    );
    const fingerprint = JSON.stringify(
      Object.entries(result)
        .map(([name, value]) => [name.toLowerCase(), value])
        .sort(),
    );
    const twin = seen.get(fingerprint);
    if (twin)
      throw new Error(
        `Accounts ${twin} and ${account.name} have the same credentials`,
      );
    seen.set(fingerprint, account.name);
    return { name: account.name, headers: result };
  });
}
