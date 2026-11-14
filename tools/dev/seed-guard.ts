// The dev seed writes synthetic tenants: it must only ever reach a database on this machine (F8, M2 isolation audit).
// NODE_ENV alone is not enough (a copied shell or a wrong .env can point it anywhere), so the seed checks the host
// before it opens any connection. The refusal names the host only: never the password, the user name or the URL.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'host.docker.internal']);

class NotLocal extends Error {}

function refuse(what: string): never {
  throw new NotLocal(
    `seed:dev is for a local database only (localhost, 127.0.0.1, ::1, host.docker.internal or a socket); refused ${what}.`,
  );
}

/** One host value (from the authority or a host / hostaddr query value): a local name or a socket path. */
function checkHost(raw: string): void {
  // a list of hosts (libpq allows "a,b"): every one must be local
  for (const part of raw.split(',')) {
    let host: string;
    try {
      host = decodeURIComponent(part).trim().toLowerCase();
    } catch {
      refuse('a database host that cannot be read');
    }
    if (host === '' || host.startsWith('/')) continue; // the default socket, or a socket directory
    if (!LOCAL_HOSTS.has(host)) refuse(`the database host "${host}"`);
  }
}

/** Throws unless `url` (postgres:// or postgresql://) names a database on this machine. */
export function assertLocalDatabase(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    refuse('a database address that is not a postgres:// URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:')
    refuse('a database address that is not a postgres:// URL');
  checkHost(parsed.hostname);
  for (const value of parsed.searchParams.getAll('host')) checkHost(value);
  // hostaddr is a numeric address that overrides the host: only the loopback ones
  for (const value of parsed.searchParams.getAll('hostaddr'))
    for (const part of value.split(',')) {
      const addr = part.trim().toLowerCase();
      if (addr !== '127.0.0.1' && addr !== '::1') refuse(`the database host address "${addr}"`);
    }
}

/** The URL of the seed's database, built from the loaded configuration (no user name, no password). */
export function databaseUrlOf(db: { host: string; port: number; database: string }): string {
  const host =
    db.host.includes(':') && !db.host.startsWith('[') ? `[${db.host}]` : encodeURIComponent(db.host);
  const name = encodeURIComponent(db.database);
  return host === '' ? `postgres:///${name}` : `postgres://${host}:${db.port}/${name}`;
}
