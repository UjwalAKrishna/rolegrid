import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { example, startApp, startServer } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "rolegrid-cli-"));
after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

async function cli(args: string[], input = "") {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: "1", COLUMNS: "200" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

test("prints help and the version", async () => {
  assert.match((await cli([])).stdout, /^Usage: rolegrid/);
  assert.match((await cli(["run", "--help"])).stdout, /^Usage: rolegrid/);
  assert.match((await cli(["--version"])).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("explains usage errors with exit code 2", async () => {
  const cases: [string[], RegExp][] = [
    [["scan"], /Unknown command "scan"/],
    [["run", "--nope"], /--nope/],
    [["run", "--as", "alice"], /--as does not apply/],
    [["init", "a.test"], /--engagement/],
    [["init", "a.test/path", "--engagement", "x"], /hosts\[0\]/],
    [["run", "--config", "none.json"], /No configuration at none.json/],
    [["diff"], /Found 0 saved runs/],
    [["report", "missing.json"], /ENOENT/],
  ];
  for (const [args, expected] of cases) {
    const result = await cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, expected);
  }
});

test("init writes a configuration that import accepts, once", async () => {
  const args = [
    "init",
    "https://app.example.com:8443/x",
    "--engagement",
    "TEST-1",
    "--config",
    "i.json",
  ];
  const first = await cli(args);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, "i.json"), "utf8")).hosts,
    ["app.example.com:8443"],
  );
  const second = await cli(args);
  assert.equal(second.code, 2);
  assert.match(second.stderr, /already exists/);

  const curl = "curl https://app.example.com:8443/a -H 'Cookie: sid=secret'";
  const imported = await cli(
    ["import", "-", "--as", "alice", "--config", "i.json", "--requests", "-"],
    curl,
  );
  assert.equal(imported.code, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout), [
    {
      as: "alice",
      method: "GET",
      url: "https://app.example.com:8443/a",
      headers: {},
    },
  ]);
  const unknown = await cli(
    ["import", "-", "--as", "eve", "--config", "i.json"],
    curl,
  );
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /one of alice, bob/);

  // No cookies in the environment: nothing may be sent.
  const run = await cli(
    ["run", "--config", "i.json", "--requests", "-"],
    imported.stdout,
  );
  assert.equal(run.code, 2);
  assert.match(run.stderr, /environment variable ALICE_COOKIE/);
});

test("import, run, diff and report on the example app", async () => {
  const setup = async (port: number) => {
    await writeFile(
      join(dir, "rolegrid.json"),
      await example("rolegrid.json", port),
    );
    await writeFile(join(dir, "alice.har"), await example("alice.har", port));
    await writeFile(join(dir, "carol.sh"), await example("carol.sh", port));
  };
  await startApp(18720);
  await setup(18720);
  const imported = await cli(["import", "alice.har", "--as", "alice"]);
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stdout, /Added 8 requests as alice/);
  assert.match(
    imported.stdout,
    /1 static file, 1 host not listed \(analytics.example.net\)/,
  );
  assert.match(imported.stdout, /1 write, replayed only with --allow-writes/);
  assert.match(
    (await cli(["import", "alice.har", "--as", "alice"])).stdout,
    /Added 0 requests.*8 already there/,
  );
  assert.equal((await cli(["import", "carol.sh", "--as", "carol"])).code, 0);
  assert.ok(
    !(await readFile(join(dir, "requests.json"), "utf8")).includes("captured-"),
  );

  const first = await cli(["run"]);
  assert.equal(first.code, 1, first.stderr);
  assert.match(
    first.stdout,
    /GET \/api\/invoices\/101 +200 baseline +! 200 same +200 same +401 denied\n/,
  );
  assert.match(first.stdout, /Unexpected \(6\)/);
  assert.match(first.stdout, /1 write skipped/);

  const json = await cli(["run", "--json"]);
  assert.equal(json.code, 1);
  assert.equal(JSON.parse(json.stdout).rows.length, 8);
  const unchanged = await cli(["diff"]);
  assert.equal(unchanged.code, 0, unchanged.stdout + unchanged.stderr);

  const report = await cli(["report", "--out", "-"]);
  assert.match(report.stdout, /^<!doctype html>/);
  assert.equal((await cli(["report"])).stdout, "Wrote rolegrid-report.html\n");

  // An outside request added to the file by hand stops the whole run.
  const requests = JSON.parse(
    await readFile(join(dir, "requests.json"), "utf8"),
  );
  const outside = [
    ...requests,
    { ...requests[0], url: "https://other.example.net/" },
  ];
  const refused = await cli(
    ["run", "--requests", "-"],
    JSON.stringify(outside),
  );
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /Nothing was sent/);
});

test("exit code 0 when all is as expected, and --strict wants every result marked", async () => {
  await startApp(18721, true);
  const config = JSON.parse(await example("rolegrid.json", 18721));
  await writeFile(join(dir, "f.json"), JSON.stringify(config));
  const requests = JSON.stringify(
    ["/health", "/api/me"].map((path) => ({
      as: "alice",
      method: "GET",
      url: `http://localhost:18721${path}`,
    })),
  );
  const args = ["run", "--requests", "-", "--runs", "fixed"];
  const passed = await cli(
    [...args, "--strict", "--config", "f.json"],
    requests,
  );
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  await writeFile(
    join(dir, "u.json"),
    JSON.stringify({ ...config, expect: [] }),
  );
  const unmarked = await cli([...args, "--config", "u.json"], requests);
  assert.equal(unmarked.code, 0, unmarked.stderr);
  assert.match(unmarked.stdout, /8 unmarked/);
  assert.equal(
    (await cli([...args, "--strict", "--config", "u.json"], requests)).code,
    1,
  );
});

test("--follow-redirects applies to run only and records hops", async () => {
  await startServer(18723, (request, response) => {
    if (request.url === "/old") {
      response.writeHead(302, { Location: "/new" }).end();
    } else {
      response.end("open");
    }
  });
  const config = {
    engagement: "TEST-1",
    hosts: ["localhost:18723"],
    accounts: { alice: { headers: { Authorization: "a" } } },
  };
  await writeFile(join(dir, "r.json"), JSON.stringify(config));
  const requests = JSON.stringify([
    { as: "alice", method: "GET", url: "http://localhost:18723/old" },
  ]);
  const args = ["--config", "r.json", "--requests", "-", "--runs", "redirects"];
  const followed = await cli(["run", "--follow-redirects", ...args], requests);
  assert.equal(followed.code, 0, followed.stderr);
  assert.match(followed.stdout, /200 baseline/);
  assert.match(
    followed.stdout,
    /alice: 302 to http:\/\/localhost:18723\/new\n/,
  );
  const plain = await cli(["run", ...args], requests);
  assert.match(plain.stdout, /302 baseline/);
  assert.match(
    (await cli(["diff", "--follow-redirects"])).stderr,
    /does not apply to "diff"/,
  );
});

test("exit code 2 when a result is inconclusive", async () => {
  await startApp(18722);
  await writeFile(join(dir, "n.json"), await example("rolegrid.json", 18722));
  const requests = JSON.stringify([
    { as: "bob", method: "GET", url: "http://localhost:18722/api/projects/99" },
  ]);
  const result = await cli(
    ["run", "--config", "n.json", "--requests", "-", "--runs", "other"],
    requests,
  );
  assert.equal(result.code, 2);
  assert.match(result.stdout, /Inconclusive/);
  assert.match(
    result.stdout,
    /does not work for the account it was captured with/,
  );
});
