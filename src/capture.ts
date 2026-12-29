import { parseBurp } from "./burp.ts";
import { parseCurl } from "./curl.ts";
import { parseHar } from "./har.ts";
import type { Captured } from "./requests.ts";

export const FORMATS = ["har", "burp", "curl"] as const;
export type Format = (typeof FORMATS)[number];

/** The three formats start differently, so the file name does not matter. */
export function detectFormat(source: string): Format {
  const start = source.replace(/^\uFEFF/, "").trimStart();
  if (start.startsWith("{")) return "har";
  if (start.startsWith("<")) return "burp";
  if (/^(?:#|\S*curl(?:\.exe)?\s)/.test(start)) return "curl";
  throw new Error(
    "Expected a HAR file, a Burp Suite XML file or curl commands",
  );
}

export function parseCapture(
  source: string,
  format: Format = detectFormat(source),
): Captured[] {
  switch (format) {
    case "har":
      return parseHar(source);
    case "burp":
      return parseBurp(source);
    case "curl":
      return parseCurl(source);
  }
}
