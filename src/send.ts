import http from "node:http";
import https from "node:https";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";
import type { Config } from "./config.ts";
import { hostAllowed } from "./hosts.ts";

export interface Answer {
  status: number;
  location: string | null;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The body went over the size limit and was cut off. */
  truncated: boolean;
  ms: number;
}

export interface Outgoing {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer | null;
}

export type Send = (request: Outgoing) => Promise<Answer>;

export const BODY_LIMIT = 5 * 1024 * 1024;
export const TIMEOUT_MS = 30_000;

const DECODERS: Record<
  string,
  (body: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>
> = {
  gzip: promisify(gunzip),
  "x-gzip": promisify(gunzip),
  deflate: promisify(inflate),
  br: promisify(brotliDecompress),
};

async function decode(
  body: Buffer,
  encoding: string | undefined,
): Promise<Buffer> {
  const name = (encoding ?? "").trim().toLowerCase();
  if (name === "" || name === "identity" || body.length === 0) return body;
  const decoder = DECODERS[name];
  if (!decoder)
    throw new Error(`the answer uses the unknown encoding "${name}"`);
  return decoder(body, { maxOutputLength: BODY_LIMIT });
}

function exchange(request: Outgoing, verify: boolean): Promise<Answer> {
  const { method, url, headers, body } = request;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const outgoing = (url.protocol === "https:" ? https : http).request(url, {
      method,
      headers: {
        ...headers,
        "Accept-Encoding": "identity",
        ...(body && { "Content-Length": body.length }),
      },
      // One connection per request: nothing about one account is carried over to the next.
      agent: false,
      rejectUnauthorized: verify,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    outgoing.on("error", (error) =>
      reject(
        error.name === "TimeoutError" || error.name === "AbortError"
          ? new Error(`no complete answer within ${TIMEOUT_MS / 1000} s`)
          : error,
      ),
    );
    outgoing.on("response", (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      const finish = async () => {
        const raw = Buffer.concat(chunks);
        resolve({
          status: response.statusCode ?? 0,
          location: response.headers.location ?? null,
          headers: response.headers,
          body: truncated
            ? raw
            : await decode(raw, response.headers["content-encoding"]),
          truncated,
          ms: Math.round(performance.now() - started),
        });
      };
      response.on("data", (chunk: Buffer) => {
        if (truncated) return;
        size += chunk.length;
        chunks.push(chunk);
        if (size > BODY_LIMIT) {
          truncated = true;
          finish().catch(reject);
          outgoing.destroy();
        }
      });
      response.on("end", () => finish().catch(reject));
      response.on("error", reject);
    });
    outgoing.end(body ?? undefined);
  });
}

/** Sends one request at a time, no faster than the configured rate, and only to listed hosts. */
export function createSender(
  config: Pick<Config, "hosts" | "invalidCertificates" | "requestsPerSecond">,
): Send {
  const interval = 1000 / config.requestsPerSecond;
  let next = 0;
  return async (request) => {
    if (!hostAllowed(config.hosts, request.url)) {
      throw new Error(`${request.url.host} is not in "hosts"`);
    }
    const wait = next - performance.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    next = performance.now() + interval;
    return exchange(
      request,
      !hostAllowed(config.invalidCertificates, request.url),
    );
  };
}
