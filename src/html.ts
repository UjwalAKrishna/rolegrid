import { createHash } from "node:crypto";
import { cellText, explain, hopText, labeller, plural } from "./grid.ts";
import type { Cell, Run } from "./replay.ts";
import { totals } from "./runs.ts";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const safe = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

const WORDS = {
  pass: "as expected",
  fail: "unexpected",
  inconclusive: "inconclusive",
  unmarked: "no expected result",
};

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --text: #16191d; --muted: #59626d; --line: #d9dee4;
  --pass: #17693f; --pass-bg: #e6f4eb; --fail: #a3171f; --fail-bg: #fde4e5; --unsure: #744d00; --unsure-bg: #fdf0cf; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f1216; --card: #171b21; --text: #e6e9ed; --muted: #9ba5b0; --line: #2c333c;
  --pass: #7fd6a3; --pass-bg: #142b20; --fail: #ff9ca0; --fail-bg: #40191d; --unsure: #f1cb72; --unsure-bg: #382c10; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 90rem; padding: 2rem 1.25rem; background: var(--bg); color: var(--text); font: 1rem/1.5 system-ui, sans-serif; }
h1 { margin: 0; font-size: 1.6rem; } h2 { margin: 2rem 0 .75rem; font-size: 1.15rem; }
.meta, footer { color: var(--muted); } footer { margin-top: 2rem; font-size: .875rem; }
.totals { display: flex; flex-wrap: wrap; gap: .75rem; margin: 1.25rem 0; padding: 0; list-style: none; }
.totals li { padding: .5rem 1rem; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
.totals b { font-size: 1.35rem; margin-right: .35rem; }
.warning { padding: .75rem 1rem; border-radius: 8px; background: var(--unsure-bg); color: var(--unsure); }
.scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
table { width: 100%; border-collapse: collapse; font-size: .9rem; }
th, td { padding: .55rem .75rem; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
tr:last-child > * { border-bottom: 0; }
tbody th { min-width: 16rem; font-weight: 400; overflow-wrap: anywhere; } code { font: .85rem ui-monospace, Consolas, monospace; }
td { white-space: nowrap; } td small, th small { display: block; color: var(--muted); }
td.pass { background: var(--pass-bg); color: var(--pass); } td.fail { background: var(--fail-bg); color: var(--fail); font-weight: 600; }
td.inconclusive { background: var(--unsure-bg); color: var(--unsure); }
td.pass small, td.fail small, td.inconclusive small { color: inherit; font-weight: 400; }
small.hop { min-width: 14rem; white-space: normal; overflow-wrap: anywhere; }
label { display: inline-block; margin-bottom: .75rem; } body:has(#only:checked) tr.quiet { display: none; }
.findings { margin: 0; padding: 0; list-style: none; } .findings li { margin-bottom: .6rem; padding: .75rem 1rem; border: 1px solid var(--line); border-left: 4px solid var(--unsure); border-radius: 6px; background: var(--card); overflow-wrap: anywhere; }
.findings li.fail { border-left-color: var(--fail); } .findings p { margin: .25rem 0 0; } .findings small { color: var(--muted); }
`;

/** One file without scripts or requests, so it can be attached to a report. */
export function renderHtml(run: Run): string {
  const label = labeller(run.rows.map((row) => row.url));
  const count = totals(run);
  const attention = (cell: Cell) =>
    cell.verdict === "fail" || cell.verdict === "inconclusive";

  const findings = (["fail", "inconclusive"] as const).flatMap((verdict) =>
    run.rows.flatMap((row) =>
      Object.entries(row.cells)
        .filter(([, cell]) => cell.verdict === verdict)
        .map(([account, cell]) => {
          const where =
            cell.differences.length > 0
              ? `<p><small>Differs from ${safe(row.as)} at ${cell.differences.map((path) => `<code>${safe(path)}</code>`).join(", ")}</small></p>`
              : "";
          return `<li class="${verdict}"><code>${safe(label(row.method, row.url))}</code><p>${safe(explain(row, account, cell))}</p>${where}</li>`;
        }),
    ),
  );
  const body = run.rows.map((row) => {
    const cells = run.accounts.map((account) => {
      const cell = row.cells[account] as Cell;
      const hops = (cell.redirects ?? [])
        .map((hop) => `<small class="hop">${safe(hopText(hop))}</small>`)
        .join("");
      return `<td class="${cell.verdict}">${safe(cellText(cell))}<small>${WORDS[cell.verdict]}</small>${hops}</td>`;
    });
    const quiet = Object.values(row.cells).some(attention)
      ? ""
      : ' class="quiet"';
    const ignored =
      row.ignored.length > 0
        ? `<small>Not compared: ${row.ignored.map(safe).join(", ")}</small>`
        : "";
    return `<tr${quiet}><th scope="row"><code>${safe(label(row.method, row.url))}</code><small>captured as ${safe(row.as)}</small>${ignored}</th>${cells.join("")}</tr>`;
  });
  const hosts = [...new Set(run.rows.map((row) => new URL(row.url).host))].join(
    ", ",
  );
  const policy = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Access grid: ${safe(run.engagement)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Access grid</h1>
<p class="meta">${safe(run.engagement)}<br>${safe(hosts)}<br>${safe(run.startedAt)}, ${plural(run.rows.length, "request")}, ${plural(run.sent, "send")}</p>
<ul class="totals">
<li><b>${count.fail}</b>unexpected</li>
<li><b>${count.inconclusive}</b>inconclusive</li>
<li><b>${count.pass}</b>as expected</li>
<li><b>${count.unmarked}</b>without an expected result</li>
</ul>
${run.warnings.map((text) => `<p class="warning">${safe(text)}</p>`).join("\n")}
${findings.length > 0 ? `<h2>Needs attention</h2>\n<ul class="findings">\n${findings.join("\n")}\n</ul>` : ""}
<h2>All requests</h2>
<label><input type="checkbox" id="only"> Only rows that need attention</label>
<div class="scroll"><table>
<thead><tr><th scope="col">Request</th>${run.accounts.map((account) => `<th scope="col">${safe(account)}</th>`).join("")}</tr></thead>
<tbody>
${body.join("\n")}
</tbody>
</table></div>
${run.skippedWrites > 0 ? `<p class="meta">${plural(run.skippedWrites, "write")} skipped.</p>` : ""}
<footer>rolegrid ${safe(run.version)}. Bodies are not included, but URLs can be confidential. For authorised testing only.</footer>
</body>
</html>
`;
}
