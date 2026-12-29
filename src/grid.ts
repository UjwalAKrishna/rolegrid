import type { Cell, Hop, Row, Run } from "./replay.ts";
import { type Change, totals } from "./runs.ts";
import type { Verdict } from "./verdict.ts";

export type Colour = "green" | "red" | "yellow" | "dim" | "bold";
export type Paint = (colour: Colour, value: string) => string;

export const MARKS: Record<Verdict, string> = {
  pass: " ",
  fail: "!",
  unmarked: " ",
  inconclusive: "?",
};

/** Keeps text from a capture or a target from sending control codes to the terminal. */
export const printable = (value: string) => value.replace(/\p{Cc}/gu, "?");

export const cellText = (cell: Cell) =>
  `${cell.status ?? "---"} ${cell.outcome}`;

/** The host is left out when every request goes to the same one. */
export function labeller(
  urls: readonly string[],
): (method: string, url: string) => string {
  const oneHost = new Set(urls.map((url) => new URL(url).origin)).size <= 1;
  return (method, url) => {
    const { pathname, search } = new URL(url);
    return printable(`${method} ${oneHost ? pathname + search : url}`);
  };
}

const EXPECTED = {
  allow: "access",
  separate: "content of its own",
  deny: "denied",
};

/** One sentence about a result that needs attention. Also used by the HTML report. */
export function explain(row: Row, account: string, cell: Cell): string {
  const got = {
    baseline: `${account} has access`,
    same: `${account} got the same content as ${row.as}`,
    different: `${account} got an answer with other content`,
    accepted: `${account} was allowed to do it`,
    denied: `${account} was denied`,
    error: `${account} got no usable answer`,
  }[cell.outcome];
  const status = cell.status === null ? "" : ` (${cell.status})`;
  const note =
    cell.note && cell.verdict === "inconclusive"
      ? `: ${printable(cell.note)}`
      : "";
  const expected = cell.expected
    ? `, expected: ${EXPECTED[cell.expected]}`
    : "";
  return `${got}${status}${note}${expected}`;
}

/** "302 /home" for a redirect that was followed, and the reason for one that was not. */
export const hopText = ({ status, to, stopped }: Hop) =>
  printable(
    `${status} to ${to}${stopped === null ? "" : ` (not followed: ${stopped})`}`,
  );

function shorten(value: string, width: number): string {
  if (value.length <= width) return value;
  const tail = Math.floor((width - 3) / 2);
  return `${value.slice(0, width - 3 - tail)}...${value.slice(value.length - tail)}`;
}

function paintCell(cell: Cell, text: string, paint: Paint): string {
  if (cell.verdict === "fail") return paint("red", text);
  if (cell.verdict === "inconclusive") return paint("yellow", text);
  if (cell.verdict === "pass") return paint("green", text);
  // Nobody said what to expect, so point at whoever got the baseline's content.
  return cell.outcome === "same" || cell.outcome === "accepted"
    ? paint("yellow", text)
    : text;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function renderGrid(run: Run, paint: Paint, columns: number): string {
  const label = labeller(run.rows.map((row) => row.url));
  const widths = run.accounts.map((account) =>
    Math.max(
      account.length,
      ...run.rows.map((row) => cellText(row.cells[account] as Cell).length),
    ),
  );
  const labels = run.rows.map((row) => label(row.method, row.url));
  const taken = widths.reduce((sum, width) => sum + width + 4, 0);
  const width = Math.min(
    Math.max(7, ...labels.map((text) => text.length)),
    Math.max(24, columns - taken),
  );
  const lines = [
    [
      "request".padEnd(width),
      ...run.accounts.map(
        (account, index) => `    ${account.padEnd(widths[index] ?? 0)}`,
      ),
    ].join(""),
  ].map((line) => paint("bold", line.trimEnd()));
  run.rows.forEach((row, index) => {
    const cells = run.accounts.map((account, column) => {
      const cell = row.cells[account] as Cell;
      const last = column === run.accounts.length - 1;
      const text = `${MARKS[cell.verdict]} ${cellText(cell).padEnd(last ? 0 : (widths[column] ?? 0))}`;
      return `  ${paintCell(cell, text, paint)}`;
    });
    lines.push(
      shorten(labels[index] ?? "", width).padEnd(width) + cells.join(""),
    );
  });

  const list = (verdict: Verdict, colour: Colour, title: string) => {
    const entries = run.rows.flatMap((row, index) =>
      run.accounts
        .map((account): [string, Cell] => [account, row.cells[account] as Cell])
        .filter(([, cell]) => cell.verdict === verdict)
        .map(
          ([account, cell]) =>
            `  ${paint(colour, MARKS[verdict])} ${labels[index]}\n      ${explain(row, account, cell)}`,
        ),
    );
    if (entries.length > 0)
      lines.push("", paint("bold", `${title} (${entries.length})`), ...entries);
  };
  list("fail", "red", "Unexpected");
  list("inconclusive", "yellow", "Inconclusive");
  const redirects = run.rows.flatMap((row, index) =>
    run.accounts.flatMap((account) => {
      const hops = row.cells[account]?.redirects ?? [];
      return hops.length === 0
        ? []
        : [
            `    ${labels[index]}\n      ${account}: ${hops.map(hopText).join(", then ")}`,
          ];
    }),
  );
  if (redirects.length > 0) {
    lines.push("", paint("bold", `Redirects (${redirects.length})`));
    lines.push(...redirects);
  }
  if (run.warnings.length > 0)
    lines.push(
      "",
      ...run.warnings.map((text) => paint("yellow", printable(text))),
    );

  const count = totals(run);
  lines.push(
    "",
    `${plural(run.rows.length, "request")}, ${plural(run.sent, "send")}: ${count.pass} as expected, ${count.fail} unexpected, ${count.inconclusive} inconclusive, ${count.unmarked} unmarked`,
  );
  const renewed = Object.entries(run.renewals ?? {}).map(
    ([account, times]) => `${account} (${times})`,
  );
  if (renewed.length > 0) lines.push(`Sessions renewed: ${renewed.join(", ")}`);
  if (run.skippedWrites > 0) {
    lines.push(
      `${plural(run.skippedWrites, "write")} skipped; replay writes with --allow-writes`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderDiff(changes: readonly Change[], paint: Paint): string {
  if (changes.length === 0) return "No result changed.\n";
  const label = labeller(changes.map((change) => change.url));
  const colours: Partial<Record<Change["kind"], Colour>> = {
    "new failure": "red",
    fixed: "green",
  };
  const text = (cell: Cell | null) =>
    cell ? cellText(cell) : "not in this run";
  const lines = changes.map((change) => {
    const { kind, method, url, account, before, after } = change;
    const colour = colours[kind];
    const shown = kind.padEnd(11);
    const expected =
      before && after && before.expected !== after.expected
        ? `, expected ${before.expected ?? "nothing"} -> ${after.expected ?? "nothing"}`
        : "";
    return `${colour ? paint(colour, shown) : shown}  ${label(method, url)}\n             ${account}: ${text(before)} -> ${text(after)}${expected}`;
  });
  return `${lines.join("\n")}\n\n${plural(changes.length, "result")} changed.\n`;
}
