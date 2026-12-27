/** Readers for JSON files that people edit by hand. Unknown keys are errors, so a typo is never ignored. */
export type Json = Record<string, unknown>;

export function object(
  value: unknown,
  where: string,
  keys?: readonly string[],
): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (keys && !keys.includes(key)) {
      throw new Error(
        `${where} has an unknown key "${key}"; expected ${keys.join(", ")}`,
      );
    }
  }
  return value as Json;
}

export function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${where} must be a non-empty string`);
  }
  return value;
}

export function list<T>(
  value: unknown,
  where: string,
  item: (value: unknown, where: string) => T,
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
  return value.map((entry, index) => item(entry, `${where}[${index}]`));
}

/** Header names and values are checked here so that a bad one is reported before anything is sent. */
export function headers(value: unknown, where: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, content] of Object.entries(object(value ?? {}, where))) {
    if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name)) {
      throw new Error(`${where} has an invalid header name "${name}"`);
    }
    // Printable Latin-1 and tab, which is all that an HTTP header can carry.
    if (
      typeof content !== "string" ||
      !/^[\t -~\u0080-\u00ff]*$/.test(content)
    ) {
      throw new Error(`${where}.${name} must be a string on one line`);
    }
    result[name] = content;
  }
  return result;
}

export function parseJson(source: string, where: string): unknown {
  try {
    return JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${where} is not valid JSON: ${(error as Error).message}`);
  }
}
