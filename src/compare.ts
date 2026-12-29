/**
 * Decides whether two answers carry the same content. What is allowed to differ is learned from
 * two answers to the same request by the same account.
 */
export interface Comparison {
  same: boolean;
  /** False when nothing was left to compare, so `same` proves nothing. */
  comparable: boolean;
  /** Where the answers differ, for people to read. */
  differences: string[];
}

type Content =
  | { kind: "json"; value: unknown }
  | { kind: "text"; tokens: string[] }
  | { kind: "binary"; bytes: Buffer };

/** Above this, leftover array elements are paired by position instead of by similarity. */
const PAIRING_LIMIT = 100;

function parseContent(body: Buffer): Content {
  const text = body.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(body))
    return { kind: "binary", bytes: body };
  if (/^\uFEFF?\s*[[{"]/.test(text)) {
    try {
      const value = JSON.parse(text.replace(/^\uFEFF/, ""), exactNumbers);
      if (!tooDeep(value)) return { kind: "json", value };
    } catch {
      // Not JSON after all.
    }
  }
  const tokens = text
    .split(/\r?\n|(?<=>)|(?=<)/)
    .map((token) => token.trim())
    .filter((token) => token !== "");
  return { kind: "text", tokens };
}

/** Real documents are not nested this deeply, and recursion into one that is would overflow the stack. */
function tooDeep(root: unknown): boolean {
  let level = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > 200) return true;
    level = level.flatMap((value) =>
      typeof value === "object" && value !== null ? Object.values(value) : [],
    );
  }
  return false;
}

/** Keeps the digits of ids beyond 2^53, which would otherwise round to the same number. */
function exactNumbers(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  return typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    context?.source
    ? `number ${context.source}`
    : value;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const member = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;

/** Removes ignored paths, sorts object keys and array elements. */
function normalise(
  value: unknown,
  path: string,
  ignored: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value)) {
    if (ignored.has(`${path}[*]`)) return [];
    return value
      .map((entry) => normalise(entry, `${path}[*]`, ignored))
      .map((entry) => ({ entry, key: JSON.stringify(entry) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ entry }) => entry);
  }
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => !ignored.has(member(path, key)))
        .map((key) => [key, normalise(value[key], member(path, key), ignored)]),
    );
  }
  return value;
}

/** Whether there is a value other than empty objects and arrays. */
function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasValue);
  if (isObject(value)) return Object.values(value).some(hasValue);
  return true;
}

/** Every value with its place, to measure how alike two array elements are. */
function facts(value: unknown, path = ""): string[] {
  if (typeof value !== "object" || value === null) {
    return [`${path}=${JSON.stringify(value)}`];
  }
  return Object.entries(value).flatMap(([key, inner]) =>
    facts(inner, Array.isArray(value) ? `${path}[]` : `${path}.${key}`),
  );
}

/** The parts of two arrays that have no equal counterpart, paired so that similar elements meet. */
function unmatched(
  a: unknown[],
  b: unknown[],
): { pairs: [unknown, unknown][]; uneven: boolean } {
  const left = new Map<string, unknown[]>();
  for (const entry of a) {
    const key = JSON.stringify(entry);
    const equal = left.get(key);
    if (equal) equal.push(entry);
    else left.set(key, [entry]);
  }
  const restB = b.filter((entry) => !left.get(JSON.stringify(entry))?.pop());
  const restA = [...left.values()].flat();
  const uneven = restA.length !== restB.length;
  if (restA.length > PAIRING_LIMIT || restB.length > PAIRING_LIMIT) {
    return {
      pairs: restA
        .slice(0, restB.length)
        .map((entry, index) => [entry, restB[index]]),
      uneven,
    };
  }
  const candidates = restB.map((entry) => ({
    entry,
    facts: new Set(facts(entry)),
  }));
  const pairs: [unknown, unknown][] = [];
  for (const entry of restA) {
    const own = facts(entry);
    let best = 0;
    let most = -1;
    candidates.forEach((candidate, index) => {
      const shared = own.filter((fact) => candidate.facts.has(fact)).length;
      if (shared > most) {
        most = shared;
        best = index;
      }
    });
    const [partner] = candidates.splice(best, 1);
    if (partner) pairs.push([entry, partner.entry]);
  }
  return { pairs, uneven };
}

/** Paths at which two normalised values differ. */
function differingPaths(a: unknown, b: unknown, path: string): string[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    const { pairs, uneven } = unmatched(a, b);
    const inside = pairs.flatMap(([x, y]) =>
      differingPaths(x, y, `${path}[*]`),
    );
    return [...new Set(uneven ? [`${path}[*]`, ...inside] : inside)];
  }
  if (isObject(a) && isObject(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(
      (key) =>
        Object.hasOwn(a, key) && Object.hasOwn(b, key)
          ? differingPaths(a[key], b[key], member(path, key))
          : [member(path, key)],
    );
  }
  return a === b ? [] : [path];
}

export class Comparer {
  readonly #baseline: Content;
  readonly #paths: Set<string>;
  readonly #positions = new Set<number>();
  #comparable: boolean;

  /** `ignore` holds JSON paths that the user never wants compared. */
  constructor(first: Buffer, second: Buffer, ignore: readonly string[]) {
    this.#baseline = parseContent(first);
    this.#paths = new Set(ignore);
    const again = parseContent(second);
    const baseline = this.#baseline;
    if (baseline.kind === "json" && again.kind === "json") {
      const a = normalise(baseline.value, "$", this.#paths);
      const b = normalise(again.value, "$", this.#paths);
      for (const path of differingPaths(a, b, "$")) this.#paths.add(path);
      this.#comparable =
        !this.#paths.has("$") &&
        hasValue(normalise(baseline.value, "$", this.#paths));
    } else if (baseline.kind === "text" && again.kind === "text") {
      baseline.tokens.forEach((token, index) => {
        if (token !== again.tokens[index]) this.#positions.add(index);
      });
      this.#comparable =
        baseline.tokens.length === again.tokens.length &&
        this.#positions.size < baseline.tokens.length;
    } else {
      this.#comparable =
        baseline.kind === "binary" &&
        again.kind === "binary" &&
        baseline.bytes.equals(again.bytes);
    }
  }

  /** What differed between the two baseline answers, or was ignored by the user. */
  get learned(): string[] {
    const count = this.#positions.size;
    if (count > 0) {
      return [`${count} changing part${count === 1 ? "" : "s"} of the text`];
    }
    return [...this.#paths].sort();
  }

  get comparable(): boolean {
    return this.#comparable;
  }

  compare(body: Buffer): Comparison {
    const other = parseContent(body);
    const baseline = this.#baseline;
    const result = (differences: string[]): Comparison => ({
      same: differences.length === 0,
      comparable: this.#comparable,
      differences,
    });
    if (
      !this.#comparable &&
      !(baseline.kind === "json" && other.kind === "json")
    ) {
      const empty = baseline.kind === "text" && baseline.tokens.length === 0;
      if (!empty) return result(["the baseline changes on every send"]);
      return result(body.length === 0 ? [] : ["the baseline is empty"]);
    }
    if (baseline.kind === "json" && other.kind === "json") {
      if (this.#paths.has("$"))
        return result(["the baseline changes on every send"]);
      return result(
        differingPaths(
          normalise(baseline.value, "$", this.#paths),
          normalise(other.value, "$", this.#paths),
          "$",
        ),
      );
    }
    if (baseline.kind === "text" && other.kind === "text") {
      if (baseline.tokens.length !== other.tokens.length)
        return result(["the text has another length"]);
      const changed = baseline.tokens.filter(
        (token, index) =>
          !this.#positions.has(index) && token !== other.tokens[index],
      ).length;
      return result(
        changed === 0
          ? []
          : [`${changed} of ${baseline.tokens.length} parts of the text`],
      );
    }
    if (baseline.kind === "binary" && other.kind === "binary") {
      return result(
        baseline.bytes.equals(other.bytes) ? [] : ["the file contents"],
      );
    }
    return result(["the kind of content"]);
  }
}
