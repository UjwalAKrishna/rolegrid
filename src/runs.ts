import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Cell, Row, Run } from "./replay.ts";
import { object, parseJson } from "./validate.ts";

export interface Totals {
  pass: number;
  fail: number;
  unmarked: number;
  inconclusive: number;
}

export function totals(run: Run): Totals {
  const count: Totals = { pass: 0, fail: 0, unmarked: 0, inconclusive: 0 };
  for (const row of run.rows) {
    for (const cell of Object.values(row.cells)) count[cell.verdict]++;
  }
  return count;
}

/** Saves a run under a name that sorts by time. */
export async function saveRun(directory: string, run: Run): Promise<string> {
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${run.startedAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(file, `${JSON.stringify(run, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  return file;
}

/** Saved runs, oldest first. */
export async function listRuns(directory: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    names = [];
  }
  return names
    .filter((name) => /^\d{4}-\d\d-\d\dT[\d-]+Z\.json$/.test(name))
    .sort()
    .map((name) => join(directory, name));
}

export async function loadRun(file: string): Promise<Run> {
  const run = object(parseJson(await readFile(file, "utf8"), file), file);
  if (
    run.format !== 1 ||
    !Array.isArray(run.rows) ||
    !Array.isArray(run.accounts)
  ) {
    throw new Error(`${file} is not a run saved by this version of rolegrid`);
  }
  return run as unknown as Run;
}

export interface Change {
  kind: "new failure" | "fixed" | "changed" | "added" | "removed";
  as: string;
  method: string;
  url: string;
  account: string;
  before: Cell | null;
  after: Cell | null;
}

/** Results that differ between two runs. Times, sizes and notes are not compared. */
export function diffRuns(before: Run, after: Run): Change[] {
  const changes: Change[] = [];
  const index = (run: Run) => new Map(run.rows.map((row) => [row.id, row]));
  const [old, current] = [index(before), index(after)];
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const [a, b] = [old.get(id), current.get(id)];
    const { as, method, url } = (b ?? a) as Row;
    for (const account of new Set([
      ...Object.keys(a?.cells ?? {}),
      ...Object.keys(b?.cells ?? {}),
    ])) {
      const [x, y] = [a?.cells[account] ?? null, b?.cells[account] ?? null];
      const kind = kindOf(x, y);
      if (kind)
        changes.push({ kind, as, method, url, account, before: x, after: y });
    }
  }
  return changes;
}

function kindOf(
  before: Cell | null,
  after: Cell | null,
): Change["kind"] | null {
  if (!before) return after?.verdict === "fail" ? "new failure" : "added";
  if (!after) return "removed";
  if (before.verdict !== "fail" && after.verdict === "fail")
    return "new failure";
  if (before.verdict === "fail" && after.verdict === "pass") return "fixed";
  const same =
    before.verdict === after.verdict &&
    before.outcome === after.outcome &&
    before.status === after.status &&
    before.expected === after.expected;
  return same ? null : "changed";
}
