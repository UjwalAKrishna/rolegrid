import type { Captured } from "./requests.ts";

const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

const decodeEntities = (value: string) =>
  value.replace(
    /&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi,
    (whole, hex, decimal, name) => {
      if (name) return ENTITIES[name] ?? whole;
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );

interface Field {
  value: string;
  base64: boolean;
}

/** Splits "GET / HTTP/1.1\r\nName: value\r\n\r\nbody". The URL comes from elsewhere. */
function parseRawRequest(raw: Buffer, where: string): Omit<Captured, "url"> {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf);
  const end = useCrlf ? crlf : lf;
  const head = raw
    .subarray(0, end === -1 ? raw.length : end)
    .toString("latin1");
  const [first = "", ...lines] = head.split(/\r?\n/);
  const method = /^([A-Za-z-]+) \S/.exec(first)?.[1];
  if (!method) throw new Error(`${where} does not start with a request line`);
  const headers = lines
    .filter((line) => line.indexOf(":", 1) > 0)
    .map((line): [string, string] => {
      const colon = line.indexOf(":", 1);
      return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    });
  const body = end === -1 ? null : raw.subarray(end + (useCrlf ? 4 : 2));
  return { method, headers, body };
}

/**
 * Reads the XML that Burp Suite writes for "Save items". Only this format is understood: a flat list
 * of elements with text or CDATA. The document type is skipped, so no entity it declares is expanded.
 */
export function parseBurp(source: string): Captured[] {
  const token =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z][\w.-]*)([^<>]*)>|([^<]+)/g;
  const captured: Captured[] = [];
  let item = null as Record<string, Field> | null;
  let field = null as (Field & { name: string }) | null;
  let isBurp = false;
  for (const [
    ,
    cdata,
    closing,
    name = "",
    attributes = "",
    plain,
  ] of source.matchAll(token)) {
    if (cdata !== undefined || plain !== undefined) {
      if (field) field.value += cdata ?? decodeEntities(plain ?? "");
    } else if (name === "items") {
      isBurp = true;
    } else if (name === "item") {
      if (closing && item) {
        const where = `Item ${captured.length + 1}`;
        const { url, request } = item;
        if (!url || !request)
          throw new Error(`${where} has no url or no request`);
        const raw = Buffer.from(
          request.value,
          request.base64 ? "base64" : "utf8",
        );
        captured.push({
          url: url.value.trim(),
          ...parseRawRequest(raw, where),
        });
      }
      item = closing ? null : {};
    } else if (item && closing && field?.name === name) {
      item[name] = field;
      field = null;
    } else if (item && !closing && !field) {
      field = { name, value: "", base64: /base64="true"/.test(attributes) };
    }
  }
  if (!isBurp) throw new Error('This is not a Burp Suite "Save items" file');
  return captured;
}
