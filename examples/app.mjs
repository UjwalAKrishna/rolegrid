// A small invoicing app with two tenants and four deliberate access-control mistakes.
// It is the target for the examples and the tests, and it only listens on this machine.
//   node examples/app.mjs            with the mistakes
//   node examples/app.mjs --fixed    without them
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "18700" },
    fixed: { type: "boolean", default: false },
  },
});
const { fixed } = values;

const users = {
  "demo-alice": { name: "alice", tenant: "acme", role: "member" },
  "demo-bob": { name: "bob", tenant: "globex", role: "member" },
  "demo-carol": { name: "carol", tenant: "acme", role: "admin" },
};
let invoices = [
  { id: 101, tenant: "acme", customer: "Northwind", total: 1200 },
  { id: 102, tenant: "acme", customer: "Contoso", total: 480 },
  { id: 201, tenant: "globex", customer: "Initech", total: 90 },
];
const projects = [
  { id: 7, tenant: "acme", title: "Warehouse move" },
  { id: 8, tenant: "globex", title: "New website" },
];

const shuffled = (list) => [...list].sort(() => Math.random() - 0.5);

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
  const user = users[token];

  // Like many real APIs, every answer has a new request id and time.
  const json = (status, body) =>
    response.writeHead(status, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        requestId: randomUUID(),
        servedAt: new Date().toISOString(),
        ...body,
      }),
    );
  const html = (body) =>
    response.writeHead(200, { "Content-Type": "text/html" }).end(body);
  const signIn = () => json(401, { error: "sign in first" });
  const notFound = () => json(404, { error: "not found" });
  const id = Number(pathname.split("/").at(-1));

  if (pathname === "/health") return json(200, { status: "ok" });

  if (pathname === "/api/reports/revenue") {
    // Mistake 1: nobody checks that the caller is signed in.
    if (fixed && !user) return signIn();
    if (fixed && user.tenant !== "acme") return notFound();
    return json(200, { tenant: "acme", revenue: 1680 });
  }

  if (pathname === "/settings") {
    // Answers 200 even without a session, so the status alone does not show the refusal.
    if (!user) return html("<h1>Please sign in</h1>");
    return html(
      `<h1>Settings</h1>\n<p>${user.name}</p>\n<input type="hidden" name="csrf" value="${randomUUID()}">`,
    );
  }

  if (!user) return signIn();

  if (pathname === "/api/me") {
    return json(200, { name: user.name, tenant: user.tenant });
  }

  if (pathname === "/api/invoices") {
    // Mistake 2: the filter by tenant is missing.
    const visible = fixed
      ? invoices.filter(({ tenant }) => tenant === user.tenant)
      : invoices;
    return json(200, { invoices: shuffled(visible) });
  }

  if (/^\/api\/invoices\/\d+$/.test(pathname)) {
    const invoice = invoices.find((entry) => entry.id === id);
    // Mistake 3: an invoice of another tenant is shown to anyone who knows its number.
    if (!invoice || (fixed && invoice.tenant !== user.tenant))
      return notFound();
    if (request.method === "DELETE") {
      invoices = invoices.filter((entry) => entry !== invoice);
      return json(200, { deleted: id });
    }
    return json(200, { invoice });
  }

  if (/^\/api\/projects\/\d+$/.test(pathname)) {
    const project = projects.find((entry) => entry.id === id);
    if (project?.tenant !== user.tenant) return notFound();
    return json(200, { project });
  }

  if (pathname === "/api/admin/users") {
    // Mistake 4: the role is not checked.
    if (fixed && user.role !== "admin")
      return json(403, { error: "admins only" });
    return json(200, {
      users: shuffled(Object.values(users)).filter(
        ({ tenant }) => tenant === user.tenant,
      ),
    });
  }

  return notFound();
});

server.listen(Number(values.port), "127.0.0.1", () =>
  console.log(`Listening on http://localhost:${values.port}`),
);
