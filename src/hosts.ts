/** One entry of the allowlist: `app.example.com`, `app.example.com:8443` or `*.example.com`. */
export interface HostRule {
  name: string;
  /** Null means the default port of the scheme. */
  port: number | null;
}

export function parseHostRule(value: string, where: string): HostRule {
  const wildcard = value.startsWith("*.");
  const authority = wildcard ? value.slice(2) : value;
  let url: URL;
  try {
    url = new URL(`http://${authority}`);
  } catch {
    throw new Error(`${where} is not a host name: "${value}"`);
  }
  const bare =
    url.pathname === "/" && !url.search && !url.hash && !url.username;
  if (
    !bare ||
    /[*/@?#\s]/.test(authority) ||
    (wildcard && !url.hostname.includes("."))
  ) {
    throw new Error(
      `${where} must be a host such as app.example.com, app.example.com:8443 or *.example.com, got "${value}"`,
    );
  }
  // Read from the text, because URL drops ":80".
  const port = /:(\d+)$/.exec(authority)?.[1];
  return {
    name: wildcard ? `*.${url.hostname}` : url.hostname,
    port: port === undefined ? null : Number(port),
  };
}

const defaultPort = (url: URL) => (url.protocol === "https:" ? 443 : 80);

export function hostAllowed(rules: readonly HostRule[], url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const port = url.port === "" ? defaultPort(url) : Number(url.port);
  return rules.some(
    (rule) =>
      port === (rule.port ?? defaultPort(url)) &&
      (rule.name.startsWith("*.")
        ? url.hostname.endsWith(rule.name.slice(1))
        : url.hostname === rule.name),
  );
}
