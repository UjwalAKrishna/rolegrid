import { createHash } from "node:crypto";
import { ANONYMOUS, type Config } from "./config.ts";
import { type HostRule, hostAllowed } from "./hosts.ts";
import { headers, list, object, text } from "./validate.ts";

/** What the importers produce, before anything is filtered. */
export interface Captured {
  method: string;
  url: string;
  headers: [string, string][];
  body: Buffer | null;
}

/** One request to replay. */
export interface StoredRequest {
  /** The account it was captured with. */
  as: string;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer | null;
}

export const READ_ONLY = ["GET", "HEAD", "OPTIONS"];

/** Set by the HTTP client, meaningless on a new connection, or able to turn a full answer into a 304. */
const TRANSPORT_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "expect",
  "host",
  "http2-settings",
  "if-modified-since",
  "if-none-match",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const CREDENTIAL_NAME =
  /^(?:proxy-)?authorization$|^cookie2?$|(?:^|[-_])(?:api[-_]?key|token|secret|session(?:[-_]?id)?|passw(?:or)?d|signature|jwt)$|(?:^|[-_])(?:auth|csrf|xsrf|access)[-_]?token$/i;

export const looksLikeCredential = (name: string) => CREDENTIAL_NAME.test(name);

/** The URL with values such as ?access_token= hidden, for anything that is printed or saved in a run. */
export function redactUrl(url: URL): string {
  const copy = new URL(url);
  for (const name of new Set(copy.searchParams.keys())) {
    if (looksLikeCredential(name)) copy.searchParams.set(name, "redacted");
  }
  return copy.href;
}

/** Stays the same between runs, so that runs can be compared. */
export const requestId = (request: StoredRequest): string =>
  createHash("sha256")
    .update(JSON.stringify([request.as, request.method, request.url.href]))
    .update(request.body ?? "")
    .digest("hex")
    .slice(0, 12);

const STATIC_FILE =
  /\.(?:avif|bmp|css|eot|gif|ico|jpe?g|js|map|mjs|mp4|otf|png|svg|ttf|wasm|webm|webp|woff2?)$/i;
const SIGN_OUT = /\/(?:log|sign)[-_]?(?:out|off)\/?$/i;

export const isSignOut = (url: URL) => SIGN_OUT.test(url.pathname);

export interface ImportSummary {
  requests: StoredRequest[];
  dropped: Record<string, number>;
  /** Names of query parameters that look like credentials; they are replayed as captured. */
  urlCredentials: string[];
}

/** Drops what should not be replayed and removes the credentials the capture was made with. */
export function selectRequests(
  captured: readonly Captured[],
  as: string,
  config: Config,
): ImportSummary {
  const summary: ImportSummary = {
    requests: [],
    dropped: {},
    urlCredentials: [],
  };
  const drop = (reason: string) => {
    summary.dropped[reason] = (summary.dropped[reason] ?? 0) + 1;
  };
  const accountHeaders = new Set(
    config.accounts.flatMap((account) =>
      Object.keys(account.headers).map((name) => name.toLowerCase()),
    ),
  );
  for (const entry of captured) {
    let url: URL;
    try {
      url = new URL(entry.url);
    } catch {
      drop("not a full URL");
      continue;
    }
    const method = entry.method.toUpperCase();
    if (!hostAllowed(config.hosts, url)) {
      drop(`host not listed (${url.host || url.protocol})`);
      continue;
    }
    if (method === "OPTIONS" || method === "CONNECT") {
      drop("preflight or tunnel");
      continue;
    }
    if (STATIC_FILE.test(url.pathname)) {
      drop("static file");
      continue;
    }
    if (isSignOut(url)) {
      drop("sign-out link");
      continue;
    }
    url.hash = "";
    url.username = "";
    url.password = "";
    const kept: Record<string, string> = {};
    for (const [name, value] of entry.headers) {
      const lower = name.toLowerCase();
      if (
        lower.startsWith(":") ||
        TRANSPORT_HEADERS.has(lower) ||
        accountHeaders.has(lower) ||
        looksLikeCredential(lower)
      ) {
        continue;
      }
      const same = Object.keys(kept).find(
        (other) => other.toLowerCase() === lower,
      );
      kept[same ?? name] = same ? `${kept[same]}, ${value}` : value;
    }
    for (const name of new Set(url.searchParams.keys())) {
      if (looksLikeCredential(name) && !summary.urlCredentials.includes(name)) {
        summary.urlCredentials.push(name);
      }
    }
    summary.requests.push({
      as,
      method,
      url,
      headers: headers(kept, `${method} ${url.pathname}`),
      body: entry.body?.length ? entry.body : null,
    });
  }
  return summary;
}

/** Adds requests that are not there yet. Returns how many were added. */
export function mergeRequests(
  existing: StoredRequest[],
  added: readonly StoredRequest[],
): number {
  const known = new Set(existing.map(requestId));
  const before = existing.length;
  for (const request of added) {
    const id = requestId(request);
    if (known.has(id)) continue;
    known.add(id);
    existing.push(request);
  }
  return existing.length - before;
}

function readable(body: Buffer): string | null {
  const decoded = body.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(body) ? decoded : null;
}

export function formatRequests(requests: readonly StoredRequest[]): string {
  const entries = requests.map(({ as, method, url, headers, body }) => {
    const decoded = body && readable(body);
    return {
      as,
      method,
      url: url.href,
      headers,
      ...(body &&
        (decoded === null
          ? { bodyBase64: body.toString("base64") }
          : { body: decoded })),
    };
  });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

export function parseRequests(value: unknown): StoredRequest[] {
  if (!Array.isArray(value)) throw new Error("must be an array of requests");
  return list(value, "requests", (entry, where) => {
    const raw = object(entry, where, [
      "as",
      "method",
      "url",
      "headers",
      "body",
      "bodyBase64",
    ]);
    let url: URL;
    try {
      url = new URL(text(raw.url, `${where}.url`));
    } catch {
      throw new Error(`${where}.url must be a full URL`);
    }
    if (url.username || url.password)
      throw new Error(`${where}.url must not contain credentials`);
    const method = text(raw.method, `${where}.method`).toUpperCase();
    if (!/^[A-Z-]+$/.test(method))
      throw new Error(`${where}.method is not an HTTP method`);
    const field = raw.body ?? raw.bodyBase64;
    if (field !== undefined && typeof field !== "string") {
      throw new Error(`${where}.body must be a string`);
    }
    return {
      as: text(raw.as, `${where}.as`),
      method,
      url,
      headers: headers(raw.headers, `${where}.headers`),
      body: field
        ? Buffer.from(field, raw.body === undefined ? "base64" : "utf8")
        : null,
    };
  });
}

/** Refuses the whole list when one request would leave the allowlist or names an unknown account. */
export function assertReplayable(
  requests: readonly StoredRequest[],
  config: { hosts: HostRule[]; accounts: { name: string }[] },
): void {
  const names = config.accounts.map((account) => account.name);
  for (const request of requests) {
    if (!hostAllowed(config.hosts, request.url)) {
      throw new Error(
        `${request.method} ${redactUrl(request.url)} is on a host that is not in "hosts". Nothing was sent.`,
      );
    }
    if (request.as === ANONYMOUS || !names.includes(request.as)) {
      throw new Error(
        `${request.method} ${redactUrl(request.url)} was captured as "${request.as}", which is not an account. Nothing was sent.`,
      );
    }
  }
}
