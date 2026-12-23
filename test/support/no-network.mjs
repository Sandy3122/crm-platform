// Loaded into a child process before its program (NODE_OPTIONS=--import): every connection and name lookup fails and is
// written to the file in NO_NETWORK_LOG. So a test can prove that a program works without a network (M12-18).
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const refuse = (what) => {
  appendFileSync(process.env.NO_NETWORK_LOG, `${what}\n`);
  throw new Error(`no network in this test: ${what}`);
};
net.Socket.prototype.connect = function connect(...args) {
  return refuse(`connect ${JSON.stringify(args[0])}`);
};
dns.lookup = (host) => refuse(`lookup ${host}`);
dns.promises.lookup = async (host) => refuse(`lookup ${host}`);
syncBuiltinESMExports();
