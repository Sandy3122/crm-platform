// No test may reach the outside (M12-02e, incident of 2026-12-23: a test worker used a provider's built-in address, the error was
// handled as an ordinary provider failure, and the test stayed green). vitest.config.ts loads this into every process of the
// suite with NODE_OPTIONS=--import, and the guard passes itself on to every Node process a test starts, also one given its own
// environment. Allowed: loopback, Unix sockets and the test PostgreSQL. Anything else fails at once, before a name is looked up
// or a packet leaves, with an error that names the host, and one line on stderr. A caller may swallow that error, so every refusal
// is also written down, and the run fails at its end when a test did not announce it (`expectRefused`, global-setup.ts).
//
// One place covers fetch, undici, http, https, http2, tls and net: they all connect through net.Socket. Name lookups (node:dns)
// and UDP (node:dgram) are covered beside it.
// NOT covered: programs that are not Node (openssl), worker threads (Node does not load the guard into them; nothing in this
// repository starts one), and the Playwright browser suite.
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BLOCKED = 'ERR_TEST_NETWORK_BLOCKED';
/** `host:port` of the test PostgreSQL, comma separated: set once by vitest.config.ts */
const DB = 'TEST_NETWORK_GUARD_DB';
/** a file that gets one line per refused attempt; set for the run by `guardChildren` */
const LOG = 'TEST_NETWORK_GUARD_LOG';
/** the test file that started this process */
const FROM = 'TEST_NETWORK_GUARD_FROM';
/** hosts whose refusal this test file announced, comma separated */
const EXPECTED = 'TEST_NETWORK_GUARD_EXPECTED';
const SELF = `--import=${import.meta.url}`;

// biome-ignore lint/suspicious/noExplicitAny: the patched functions keep Node's own many call shapes
type Any = any;

/** Turns the guard on for the processes this one starts. `databases` are PostgreSQL addresses as `host:port`. */
export function guardChildren(databases: readonly string[]): void {
  process.env[DB] = databases.join(',');
  process.env[LOG] ??= join(tmpdir(), `crm-test-network-guard-${process.pid}.log`);
  if (!process.env.NODE_OPTIONS?.includes(SELF))
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${SELF}`.trim();
}

/** For a test file that means to be refused: these hosts, in this file and the processes it starts, do not fail the run. */
export function expectRefused(...hosts: string[]): void {
  process.env[EXPECTED] = hosts.join(',');
}

/** What was refused and not announced since the last call, one line each: test file, kind of call, host. */
export function takeUnannounced(): string[] {
  const log = process.env[LOG];
  if (!log || !existsSync(log)) return [];
  const lines = readFileSync(log, 'utf8').split('\n');
  rmSync(log, { force: true });
  return lines.filter((l) => l !== '' && !l.endsWith('\tannounced'));
}

const databases = () => (process.env[DB] ?? '').split(',').filter((x) => x !== '');
const bare = (host: string) => host.replace(/^\[|\]$/g, '').toLowerCase();
function isLoopback(host: string): boolean {
  const h = bare(host);
  return h === 'localhost' || h === '::1' || (net.isIP(h) !== 0 && /^(::ffff:)?127\./.test(h));
}
const mayConnect = (host: string, port: unknown) =>
  isLoopback(host) || databases().includes(`${bare(host)}:${port}`);
/** an address is no question to a name server */
const mayLookUp = (host: string) =>
  isLoopback(host) || net.isIP(bare(host)) !== 0 || databases().some((d) => d.startsWith(`${bare(host)}:`));

const testFile = () => (globalThis as Any).__vitest_worker__?.filepath ?? process.env[FROM] ?? 'unknown';
function refuse(what: string, host: string): Error {
  const line = `test network guard: ${what} to ${host} refused; a test may only reach this machine`;
  process.stderr.write(`${line} (${testFile()})\n`);
  const log = process.env[LOG];
  // `host` may carry a port, or the address that a caller's own lookup gave
  const announced = (process.env[EXPECTED] ?? '')
    .split(',')
    .some((h) => h !== '' && (host === h || host.startsWith(`${h}:`) || host.startsWith(`${h} `)));
  if (log) appendFileSync(log, `${testFile()}\t${what}\t${host}${announced ? '\tannounced' : ''}\n`);
  return Object.assign(new Error(line), { code: BLOCKED, host });
}

function install(): void {
  // ---- TCP and TLS ----
  const connect = net.Socket.prototype.connect as Any;
  (net.Socket.prototype as Any).connect = function (this: net.Socket, ...args: Any[]) {
    const list = Array.isArray(args[0]) ? args[0] : args; // net.connect hands over its arguments as one list
    const first = list[0];
    const isPath = typeof first === 'string' && !/^\d+$/.test(first);
    if (isPath || first?.path) return connect.apply(this, args);
    const o = typeof first === 'object' && first !== null ? first : undefined;
    const port = o ? o.port : first;
    const host = String((o ? o.host : typeof list[1] === 'string' ? list[1] : undefined) || 'localhost');
    if (mayConnect(host, port)) return connect.apply(this, args);
    // a caller with its own lookup (the webhook egress) is judged by the address it is about to connect to
    if (typeof o?.lookup === 'function' && net.isIP(bare(host)) === 0) {
      const own = o.lookup;
      list[0] = {
        ...o,
        lookup: (name: string, opts: Any, cb: Any) =>
          own(name, opts, (e: Any, found: Any, family: Any) => {
            const all = Array.isArray(found) ? found.map((x) => x.address) : [found];
            const bad = e ? undefined : all.find((a) => !mayConnect(String(a), port));
            if (bad === undefined) cb(e, found, family);
            else cb(refuse('connection', `${host} (${bad}):${port}`));
          }),
      };
      return connect.apply(this, args);
    }
    // as a real failure arrives: a moment later, when the caller listens
    const e = refuse('connection', `${host}:${port}`);
    (this as Any).connecting = true;
    process.nextTick(() => this.destroy(e));
    return this;
  };

  // ---- names ----
  const lookup = dns.lookup as Any;
  (dns as Any).lookup = Object.assign((host: string, ...rest: Any[]) => {
    if (!host || mayLookUp(host)) return lookup(host, ...rest);
    const e = refuse('name lookup', host);
    process.nextTick(rest.at(-1), e);
    return {};
  }, lookup);
  // promisify(dns.lookup) uses Node's own promise version, copied above with the other properties
  const custom = Symbol.for('nodejs.util.promisify.custom');
  for (const s of [...Object.getOwnPropertySymbols(lookup), custom])
    if (s in lookup || s === custom)
      Object.defineProperty(dns.lookup, s, {
        value: (host: string, o?: Any) => dns.promises.lookup(host, o),
        configurable: true,
      });
  const lookupAsync = dns.promises.lookup as Any;
  (dns.promises as Any).lookup = async (host: string, ...rest: Any[]) => {
    if (host && !mayLookUp(host)) throw refuse('name lookup', host);
    return lookupAsync(host, ...rest);
  };
  // these always ask a name server; a Resolver whose servers are all on this machine with a port of their own (a test's) may be
  // asked. Without a port it is the machine's own forwarder (Linux: 127.0.0.53), and that one asks the outside
  const asks = /^(resolve|reverse|lookupService)/;
  const ownServers = (o: Any) =>
    (o instanceof dns.Resolver || o instanceof dns.promises.Resolver) &&
    o.getServers().length > 0 &&
    o.getServers().every((x: string) => net.isIP(x) === 0 && isLoopback(x.replace(/:\d+$/, '')));
  for (const o of [dns, dns.Resolver.prototype] as Any[])
    for (const k of Object.getOwnPropertyNames(o).filter((x) => asks.test(x))) {
      const real = o[k];
      o[k] = function (this: Any, host: string, ...rest: Any[]) {
        if (ownServers(this)) return real.call(this, host, ...rest);
        process.nextTick(rest.at(-1), refuse('name lookup', host));
        return {};
      };
    }
  for (const o of [dns.promises, dns.promises.Resolver.prototype] as Any[])
    for (const k of Object.getOwnPropertyNames(o).filter((x) => asks.test(x))) {
      const real = o[k];
      o[k] = async function (this: Any, host: string, ...rest: Any[]) {
        if (ownServers(this)) return real.call(this, host, ...rest);
        throw refuse('name lookup', host);
      };
    }

  // ---- UDP: send(msg, [offset, length,] port, address), connect(port, address) ----
  for (const k of ['send', 'connect'] as const) {
    const real = dgram.Socket.prototype[k] as Any;
    (dgram.Socket.prototype as Any)[k] = function (this: dgram.Socket, ...args: Any[]) {
      const host = args.slice(1).find((a) => typeof a === 'string');
      if (host !== undefined && !isLoopback(host)) throw refuse('UDP packet', host);
      return real.apply(this, args);
    };
  }

  // ---- the processes a test starts, also with an environment of their own ----
  const handDown = (): Record<string, string> => ({
    [DB]: process.env[DB] ?? '',
    [FROM]: testFile(),
    [EXPECTED]: process.env[EXPECTED] ?? '',
    ...(process.env[LOG] ? { [LOG]: process.env[LOG] } : {}),
  });
  const withGuard = (env: Record<string, string | undefined>) => ({
    ...env,
    ...handDown(),
    NODE_OPTIONS: env.NODE_OPTIONS?.includes(SELF)
      ? env.NODE_OPTIONS
      : `${env.NODE_OPTIONS ?? ''} ${SELF}`.trim(),
  });
  const proto = childProcess.ChildProcess.prototype as Any; // spawn, exec, execFile and fork all end here
  const spawn = proto.spawn;
  proto.spawn = function (o: Any) {
    const env = Object.fromEntries(
      (o.envPairs ?? []).map((p: string) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]),
    );
    return spawn.call(this, {
      ...o,
      envPairs: Object.entries(withGuard(env)).map(([k, v]) => `${k}=${v}`),
    });
  };
  for (const k of ['spawnSync', 'execFileSync', 'execSync'] as const) {
    const real = childProcess[k] as Any;
    (childProcess as Any)[k] = (file: string, ...rest: Any[]) => {
      const list = k !== 'execSync' && Array.isArray(rest[0]) ? rest.shift() : undefined;
      const o = rest[0] ?? {};
      const opts = { ...o, env: withGuard(o.env ?? process.env) };
      return list ? real(file, list, opts) : real(file, opts);
    };
  }
  // `import { lookup } from 'node:dns'` sees the guarded functions too
  syncBuiltinESMExports();
}

const installed = Symbol.for('crm.test-network-guard');
if (!(globalThis as Any)[installed]) {
  (globalThis as Any)[installed] = true;
  install();
}
