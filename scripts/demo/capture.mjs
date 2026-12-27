// Runs the built CLI against examples/app.mjs and writes website/demo-data.json.
// All terminal output in the demo comes from these runs.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand, writeDemoData } from './capture-helpers.mjs';

const fromRepo = (file) => fileURLToPath(new URL(`../../${file}`, import.meta.url));

const dir = await mkdtemp(path.join(os.tmpdir(), 'rolegrid-demo-'));
for (const file of ['rolegrid.json', 'alice.har', 'carol.sh']) {
  await copyFile(fromRepo(`examples/${file}`), path.join(dir, file));
}

async function withApp(flags, work) {
  const app = spawn(process.execPath, [fromRepo('examples/app.mjs'), ...flags], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(app.stdout, 'data');
    return await work();
  } finally {
    app.kill();
    await once(app, 'exit');
  }
}

/** Runs `npx rolegrid <line>` and returns its output. */
async function rolegrid(line, expectedCode) {
  const result = await runCommand(process.execPath, [fromRepo('dist/cli.js'), ...line.split(' ')], { cwd: dir });
  if (result.code !== expectedCode) {
    throw new Error(`Expected exit code ${expectedCode} from "${line}", got ${result.code}\n${result.output}`);
  }
  // The only change: Windows path separators.
  return result.output.replaceAll('\r', '').replaceAll('rolegrid-runs\\', 'rolegrid-runs/');
}

const command = (line) => ({ type: 'command', text: `npx rolegrid ${line}` });
const output = (text) => ({ type: 'output', text });
const pause = (ms) => ({ type: 'pause', ms });
/** Splits the output before a line, so that the grid can be read before the rest scrolls in. */
function splitBefore(text, word) {
  const at = text.lastIndexOf('\n', text.indexOf(word)) + 1;
  return [text.slice(0, at), text.slice(at)];
}

try {
  const first = await withApp([], async () => ({
    alice: await rolegrid('import alice.har --as alice', 0),
    carol: await rolegrid('import carol.sh --as carol', 0),
    run: await rolegrid('run', 1),
  }));
  const second = await withApp(['--fixed'], async () => ({
    run: await rolegrid('run', 0),
    diff: await rolegrid('diff', 1),
  }));
  const report = await rolegrid('report', 0);
  const [grid, findings] = splitBefore(first.run, 'Unexpected');

  await writeDemoData(fromRepo('website/demo-data.json'), {
    product: 'rolegrid',
    tagline: 'Replay captured requests as every account. See who can read what.',
    install: 'npm install -g rolegrid',
    url: 'https://rolegrid.pages.dev',
    accent: '#f472b6',
    og: { command: 'npx rolegrid run', text: grid.trimEnd() },
    scenes: [
      {
        title: 'Import a capture',
        caption: 'Requests from a browser or Burp Suite. Captured credentials and other hosts are left out.',
        hold: 4000,
        steps: [command('import alice.har --as alice'), output(first.alice), pause(500), command('import carol.sh --as carol'), output(first.carol)],
      },
      {
        title: 'Read the grid',
        caption: 'Every request, sent as every account and as nobody. Bob belongs to another customer.',
        hold: 6000,
        steps: [command('run'), output(grid), pause(6500), output(findings)],
      },
      {
        title: 'Fix, run again, compare',
        caption: 'With the mistakes fixed, the run exits with 0, and diff shows what changed.',
        hold: 5000,
        steps: [command('run'), output(second.run), pause(2500), command('diff'), output(second.diff)],
      },
      {
        title: 'Hand it over',
        caption: 'A report in one HTML file: no scripts, no response bodies.',
        hold: 2500,
        steps: [command('report'), output(report)],
      },
    ],
  });
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
