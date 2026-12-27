import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../examples/app.mjs", import.meta.url));

/** Starts the example app and stops it when the test file ends. Ports are fixed per test file. */
export async function startApp(port: number, fixed = false): Promise<void> {
  const child = spawn(
    process.execPath,
    [APP, "--port", String(port), ...(fixed ? ["--fixed"] : [])],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  after(async () => {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, "exit");
    }
  });
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(() => {
      throw new Error(`The example app did not start on port ${port}`);
    }),
  ]);
}

export async function startServer(
  port: number,
  listener: RequestListener,
): Promise<void> {
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
}

/** A file from examples/, pointed at another port. */
export async function example(name: string, port: number): Promise<string> {
  const source = await readFile(
    new URL(`../examples/${name}`, import.meta.url),
    "utf8",
  );
  return source.replaceAll("18700", String(port));
}
