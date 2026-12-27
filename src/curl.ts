import type { Captured } from "./requests.ts";

const ANSI_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  f: "\f",
  v: "\v",
  e: "\x1b",
  "0": "\0",
};

/** Splits text into commands the way a POSIX shell does, without expanding anything. */
export function splitCommands(source: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  let i = 0;
  const until = (quote: string): string => {
    const end = source.indexOf(quote, i);
    if (end === -1) throw new Error(`A ${quote} quote is never closed`);
    const inside = source.slice(i, end);
    i = end + 1;
    return inside;
  };
  while (i < source.length) {
    const char = source[i++] as string;
    if (char === "\\") {
      const newline = /^\r?\n/.exec(source.slice(i, i + 2))?.[0];
      if (newline) i += newline.length;
      else word = (word ?? "") + (source[i++] ?? "");
    } else if (char === "'") {
      word = (word ?? "") + until("'");
    } else if (char === "$" && source[i] === "'") {
      i++;
      word ??= "";
      for (;;) {
        const next = source[i++];
        if (next === undefined) throw new Error("A ' quote is never closed");
        if (next === "'") break;
        if (next !== "\\") {
          word += next;
          continue;
        }
        const code = /^(?:u([\da-f]{1,4})|x([\da-f]{1,2}))/i.exec(
          source.slice(i, i + 5),
        );
        if (code) {
          word += String.fromCharCode(
            Number.parseInt(code[1] ?? code[2] ?? "", 16),
          );
          i += code[0].length;
        } else {
          const escaped = source[i++] ?? "";
          word += ANSI_ESCAPES[escaped] ?? escaped;
        }
      }
    } else if (char === '"') {
      word ??= "";
      for (;;) {
        const next = source[i++];
        if (next === undefined) throw new Error('A " quote is never closed');
        if (next === '"') break;
        if (next === "\\" && /["\\$`\n]/.test(source[i] ?? "")) {
          const escaped = source[i++];
          if (escaped !== "\n") word += escaped;
        } else {
          word += next;
        }
      }
    } else if (char === "\n" || char === ";" || char === "&") {
      endCommand();
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === "#" && word === null) {
      while (i < source.length && source[i] !== "\n") i++;
    } else {
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
}

/** Options that take a value and do not change what is replayed. */
const IGNORED_WITH_VALUE = new Set([
  "-u",
  "--user",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-o",
  "--output",
  "-w",
  "--write-out",
  "-m",
  "--max-time",
  "--connect-timeout",
  "--retry",
  "-x",
  "--proxy",
  "--cacert",
  "--max-redirs",
  "--oauth2-bearer",
]);
const IGNORED = new Set([
  "-s",
  "--silent",
  "-S",
  "--show-error",
  "-k",
  "--insecure",
  "-L",
  "--location",
  "-i",
  "--include",
  "-v",
  "--verbose",
  "-f",
  "--fail",
  "--compressed",
  "--globoff",
  "-g",
  "--http1.1",
  "--http2",
  "--path-as-is",
  "-#",
  "--progress-bar",
]);
/** Short options that take a value, which may be attached as in -XPOST. */
const SHORT_WITH_VALUE = "XHdAeubomwcx";

function parseCommand(words: string[], where: string): Captured {
  let method: string | undefined;
  let url: string | undefined;
  let query = false;
  const headers: [string, string][] = [];
  const data: string[] = [];
  const has = (name: string) =>
    headers.some(([header]) => header.toLowerCase() === name);
  const rest = words.slice(1);
  while (rest.length > 0) {
    let word = rest.shift() as string;
    const long = /^(--[\w-]+)=(.*)$/s.exec(word);
    if (long) {
      word = long[1] as string;
      rest.unshift(long[2] as string);
    } else if (/^-[A-Za-z]./.test(word)) {
      // "-sXPOST" is "-s -X POST".
      const takesValue = SHORT_WITH_VALUE.includes(word[1] as string);
      rest.unshift((takesValue ? "" : "-") + word.slice(2));
      word = word.slice(0, 2);
    }
    const value = () => {
      const next = rest.shift();
      if (next === undefined)
        throw new Error(`${where}: ${word} needs a value`);
      return next;
    };
    const content = () => {
      const next = value();
      if (next.startsWith("@"))
        throw new Error(
          `${where}: reading data from a file (${next}) is not supported`,
        );
      return next;
    };
    switch (word) {
      case "-X":
      case "--request":
        method = value();
        break;
      case "-H":
      case "--header": {
        const line = value();
        const colon = line.indexOf(":", 1);
        // "Name;" is curl's way to write an empty header.
        if (colon > 0)
          headers.push([
            line.slice(0, colon).trim(),
            line.slice(colon + 1).trim(),
          ]);
        else if (line.endsWith(";")) headers.push([line.slice(0, -1), ""]);
        else throw new Error(`${where}: "${line}" is not a header`);
        break;
      }
      case "-A":
      case "--user-agent":
        headers.push(["User-Agent", value()]);
        break;
      case "-e":
      case "--referer":
        headers.push(["Referer", value()]);
        break;
      case "-d":
      case "--data":
      case "--data-ascii":
      case "--data-binary":
        data.push(content());
        break;
      case "--data-raw":
        data.push(value());
        break;
      case "--data-urlencode": {
        const [, name = "", raw = ""] =
          /^(?:([^=]*)=)?(.*)$/s.exec(content()) ?? [];
        data.push((name && `${name}=`) + encodeURIComponent(raw));
        break;
      }
      case "--json":
        data.push(content());
        if (!has("content-type"))
          headers.push(["Content-Type", "application/json"]);
        if (!has("accept")) headers.push(["Accept", "application/json"]);
        break;
      case "-G":
      case "--get":
        query = true;
        break;
      case "-I":
      case "--head":
        method ??= "HEAD";
        break;
      case "--url":
        url = value();
        break;
      default:
        if (IGNORED_WITH_VALUE.has(word)) value();
        else if (word.startsWith("-") && !IGNORED.has(word)) {
          throw new Error(`${where}: the option ${word} is not supported`);
        } else if (!word.startsWith("-")) {
          if (url !== undefined)
            throw new Error(`${where} has more than one URL`);
          url = word;
        }
    }
  }
  if (!url) throw new Error(`${where} has no URL`);
  if (!/^[a-z]+:\/\//i.test(url)) url = `http://${url}`;
  if (query && data.length > 0) {
    url += (url.includes("?") ? "&" : "?") + data.splice(0).join("&");
  }
  if (data.length > 0 && !has("content-type")) {
    headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
  }
  return {
    method: method ?? (data.length > 0 ? "POST" : "GET"),
    url,
    headers,
    body: data.length > 0 ? Buffer.from(data.join("&")) : null,
  };
}

/** Reads one or more curl commands, for example from "Copy as cURL (bash)" in a browser. */
export function parseCurl(source: string): Captured[] {
  if (/\^["\r\n]/.test(source)) {
    throw new Error(
      'These commands use Windows cmd quoting. Use "Copy as cURL (bash)" instead',
    );
  }
  return splitCommands(source).map((words, index) => {
    const where = `Command ${index + 1}`;
    if (!/^(?:.*[\\/])?curl(?:\.exe)?$/.test(words[0] ?? "")) {
      throw new Error(`${where} does not start with curl`);
    }
    return parseCommand(words, where);
  });
}
