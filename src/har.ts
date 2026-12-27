import type { Captured } from "./requests.ts";
import { list, object, parseJson, text } from "./validate.ts";

const pair = (value: unknown, where: string): [string, string] => {
  const raw = object(value, where);
  return [text(raw.name, `${where}.name`), String(raw.value ?? "")];
};

export function parseHar(source: string): Captured[] {
  const log = object(
    object(parseJson(source, "The HAR file"), "The HAR file").log,
    "log",
  );
  if (!Array.isArray(log.entries))
    throw new Error("log.entries must be an array");
  return list(log.entries, "log.entries", (entry, where) => {
    const at = `${where}.request`;
    const request = object(object(entry, where).request, at);
    const result: Captured = {
      method: text(request.method, `${at}.method`),
      url: text(request.url, `${at}.url`),
      headers: list(request.headers, `${at}.headers`, pair),
      body: null,
    };
    if (request.postData) {
      const post = object(request.postData, `${at}.postData`);
      const type = String(post.mimeType ?? "");
      if (typeof post.text === "string" && post.text !== "") {
        result.body = Buffer.from(
          post.text,
          post.encoding === "base64" ? "base64" : "utf8",
        );
      } else if (type.startsWith("application/x-www-form-urlencoded")) {
        // Some exporters write only the decoded parameters.
        const params = list(post.params, `${at}.postData.params`, pair);
        result.body = Buffer.from(new URLSearchParams(params).toString());
      }
    }
    return result;
  });
}
