// OUR OWN TOOL, NOT FOR PARTNERS (M12-18; docs/runbooks/partner-sandbox.md section 5). An administrator of a clinic runs it on their
// own computer. We hand it over ourselves: nobody may learn to type sign-in codes into a program that comes from a partner. So it
// stays out of docs/api, and a test holds that. The staff screen (M12-25b) lists clients, stops an old key and disables a client;
// registering, a new key and a change of role are only here until the form comes (M12-25c). Three jobs, chosen with ACTION:
//   (none)       register a partner's client and give it one role: PUBLIC_KEY_FILE, CLIENT_NAME, PURPOSE, ROLE
//   new-key      give an existing client a new public key (the old one works 24 hours more): CLIENT, PUBLIC_KEY_FILE
//   change-role  replace the client's roles with one: CLIENT, ROLE      (CLIENT is the id that starts with sc1.)
//                A client limited to Locations keeps that: LOCATION=<id or name> gives the role at that Location only, and
//                WIDEN=yes (only that word) gives the whole clinic. Without one of them the program refuses.
// It uses only calls the staff screen may also make, with their own rules (second factor, If-Match, the audit rows).
//
// It signs in as the administrator, keeps the session in memory only, and signs out at the end, also after Ctrl-C. One file
// without imports of ours, so that it runs alone. Node.js 22.
// Run: API_URL=... CRM_API_HOST=... PUBLIC_KEY_FILE=client-public.json CLIENT_NAME=... PURPOSE=... ROLE=... node register-client.mjs
//      API_URL=... CRM_API_HOST=... ACTION=new-key CLIENT=sc1.... PUBLIC_KEY_FILE=client-public.json node register-client.mjs
//      API_URL=... CRM_API_HOST=... ACTION=change-role CLIENT=sc1.... ROLE=... [LOCATION=... | WIDEN=yes] node register-client.mjs
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const PRIVATE_PARTS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];

/** The address to talk to, or an error: only this computer and the one host of ours that was configured. */
export function checkedOrigin(apiUrl, ourHost, otherHost = false) {
  const { protocol, hostname, origin } = new URL(apiUrl);
  if (LOOPBACK.includes(hostname)) return origin;
  if (protocol !== 'https:') throw new Error('API_URL must start with https://');
  if (hostname !== ourHost && !otherHost)
    throw new Error(`${hostname} is not our host (CRM_API_HOST). Stop here and ask us.`);
  return origin;
}

/** The public key in the file. A private one is refused here, before anything is sent, and is never printed. */
export function readPublicKey(file) {
  let jwk;
  try {
    jwk = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('PUBLIC_KEY_FILE cannot be read as a public key in JSON form');
  }
  if (jwk === null || typeof jwk !== 'object' || !jwk.kty) throw new Error('PUBLIC_KEY_FILE holds no key');
  if (PRIVATE_PARTS.some((part) => part in jwk))
    throw new Error(
      'PUBLIC_KEY_FILE holds a PRIVATE key. Nothing was sent. Ask the partner for a new key pair.',
    );
  return jwk;
}

/** Asks questions one by one. The answer to a secret one is not shown while it is typed. */
export function createPrompt({ input, output, terminal, onInterrupt }) {
  let hidden = false;
  const screen = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  const reader = createInterface({ input, output: screen, terminal, historySize: 0 });
  // in a terminal the reader gets Ctrl-C, not the process
  reader.on('SIGINT', onInterrupt);
  const lines = reader[Symbol.asyncIterator]();
  return {
    async ask(question, { secret = false } = {}) {
      reader.setPrompt(`${question}: `);
      reader.prompt();
      hidden = secret;
      const { value, done } = await lines.next();
      if (hidden) output.write('\n');
      hidden = false;
      if (done) throw new Error('stopped');
      return value.trim();
    },
    close: () => reader.close(),
  };
}

async function main() {
  const {
    API_URL,
    CRM_API_HOST,
    PUBLIC_KEY_FILE,
    CLIENT_NAME,
    PURPOSE,
    ROLE,
    ACTION,
    CLIENT,
    LOCATION,
    WIDEN,
  } = process.env;
  const job = ACTION ?? 'register';
  const needs = {
    register: { PUBLIC_KEY_FILE, CLIENT_NAME, PURPOSE, ROLE },
    'new-key': { CLIENT, PUBLIC_KEY_FILE },
    'change-role': { CLIENT, ROLE },
  }[job];
  if (!needs) throw new Error('ACTION is new-key or change-role, or not set (register)');
  const missing = ['API_URL', ...Object.keys(needs)].filter((k) => !(k === 'API_URL' ? API_URL : needs[k]));
  if (missing.length) throw new Error(`${missing.join(', ')} must be set`);
  if (WIDEN !== undefined && WIDEN !== 'yes') throw new Error('WIDEN must be the word yes, or not set');
  if (WIDEN && LOCATION) throw new Error('Set LOCATION or WIDEN=yes, not both');
  const origin = checkedOrigin(API_URL, CRM_API_HOST, process.argv.includes('--other-host'));
  const public_jwk = PUBLIC_KEY_FILE ? readPublicKey(PUBLIC_KEY_FILE) : undefined;

  let cookie;
  let csrfToken;
  let stopped = false;
  /** `always`: also after Ctrl-C, for the calls that tidy up */
  async function call(method, path, body, { headers = {}, always = false } = {}) {
    if (stopped && !always) throw new Error('stopped');
    const response = await fetch(origin + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        ...(cookie ? { cookie } : {}),
        // a change made with a session needs the session's CSRF token
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    const answer = text ? JSON.parse(text) : undefined;
    if (!response.ok)
      throw new Error(
        `${method} ${path}: ${response.status} ${answer?.code} ${JSON.stringify(answer?.errors ?? '')}`,
      );
    const session = response.headers.getSetCookie().find((c) => c.startsWith('__Host-crm_session='));
    if (session) cookie = session.split(';')[0];
    if (answer?.csrf_token) csrfToken = answer.csrf_token;
    return answer;
  }

  // Ctrl-C: the call that is running ends, the next one is refused, and the tidying up below is done
  const stop = () => {
    stopped = true;
    prompt.close();
  };
  const prompt = createPrompt({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
    onInterrupt: stop,
  });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const secret = { secret: true };

  try {
    console.log(`You will sign in at: ${new URL(origin).host}`);
    if ((await prompt.ask('Is this the address we gave you? (yes/no)')) !== 'yes') throw new Error('stopped');

    const email = await prompt.ask('Your e-mail address');
    await call('POST', '/v1/auth/code', { email });
    const code = await prompt.ask('The code from the e-mail (not shown)', secret);
    const session = await call('POST', '/v1/auth/session', { email, code });
    if (session.status === 'choose_tenant') {
      const tenant_id = await prompt.ask(`The id of the clinic, one of ${session.tenant_ids.join(', ')}`);
      await call('POST', '/v1/auth/session', { email, code, tenant_id });
    }
    const factor = await prompt.ask('The code of your authenticator app (not shown)', secret);
    await call('POST', '/v1/me/second-factor/verify', { code: factor });

    /** The client by its id (sc1....), with the version the changes need. */
    async function theClient() {
      const listed = (await call('GET', '/v1/service-clients')).data.find((c) => c.client_id === CLIENT);
      if (!listed) throw new Error(`no client ${CLIENT} in this clinic`);
      return call('GET', `/v1/service-clients/${listed.id}`);
    }
    /** The role by its name; says what it lets a client do. A role a client may not hold is refused by the API (admin_role). */
    async function theRole() {
      const roles = (await call('GET', '/v1/roles')).data;
      const role = roles.find((r) => r.name === ROLE);
      if (!role) throw new Error(`no role "${ROLE}". There are: ${roles.map((r) => r.name).join(', ')}`);
      console.log(
        `\nThe role "${ROLE}" lets the client do this: ${role.permissions.map((p) => p.key).join(', ')}`,
      );
      return role;
    }

    if (job === 'new-key') {
      const client = await theClient();
      console.log(
        `\nClient "${client.name}" (${client.client_id}) gets this new key. The old key keeps working for 24 hours.`,
      );
      if ((await prompt.ask('Change the key? (yes/no)')) !== 'yes') throw new Error('stopped');
      const withVersion = { headers: { 'if-match': client.etag } };
      await call('POST', `/v1/service-clients/${client.id}/rotate-key`, { public_jwk }, withVersion);
      console.log(
        `\nDone. ${client.client_id} has the new key. Tell the partner to change their program within 24 hours.`,
      );
    } else if (job === 'change-role') {
      const client = await theClient();
      const role = await theRole();
      const grantsPath = `/v1/service-clients/${client.id}/grants`;
      const shown = (await call('GET', grantsPath)).data;
      const places =
        shown.some((g) => g.location_id) || LOCATION ? (await call('GET', '/v1/locations')).data : [];
      const names = new Map(places.map((l) => [l.id, l.name]));
      const where = (g) =>
        g.scope_type === 'tenant'
          ? 'for the whole clinic'
          : `at ${names.get(g.location_id) ?? g.location_id}`;
      const say = (list) => list.map((g) => `"${g.role_name}" ${where(g)}`).join('; ') || 'no role';
      const state = (list) =>
        JSON.stringify(list.map((g) => [g.role_id, g.scope_type, g.location_id ?? null]).sort());
      const limited = shown.some((g) => g.scope_type !== 'tenant');
      let place = { scope_type: 'tenant' };
      if (LOCATION) {
        const found = places.find((l) => l.id === LOCATION) ?? places.find((l) => l.name === LOCATION);
        if (!found)
          throw new Error(`no Location "${LOCATION}". There are: ${places.map((l) => l.name).join(', ')}`);
        place = { scope_type: 'location', location_id: found.id };
      } else if (limited && WIDEN !== 'yes') {
        throw new Error(
          `"${client.name}" is limited now: ${say(shown)}. Nothing was changed. Say what you want: LOCATION=<id or name> gives "${ROLE}" at one Location only, WIDEN=yes gives it the whole clinic (ALL locations).`,
        );
      }
      const widening = limited && !LOCATION;
      const after = { role_id: role.id, role_name: ROLE, ...place };
      const goes = shown.filter((g) => state([g]) !== state([after]));
      console.log(`\nClient "${client.name}" (${client.client_id}).`);
      console.log(`Now it has: ${say(shown)}.`);
      console.log(`Afterwards it has only: ${say([after])}.`);
      if (goes.length > 0) console.log(`These go away: ${say(goes)}.`);
      if (widening) console.log('It will get access to ALL locations of the clinic.');
      const question = widening ? 'Give it access to ALL locations? (yes/no)' : 'Change the role? (yes/no)';
      if ((await prompt.ask(question)) !== 'yes') throw new Error('stopped');
      // somebody else may have changed it while the question was open
      if (state((await call('GET', grantsPath)).data) !== state(shown))
        throw new Error(
          'The roles of the client changed while you decided. Nothing was changed. Run the program again.',
        );
      const role_assignments = [{ role_id: role.id, ...place }];
      const done = (await call('PUT', grantsPath, { role_assignments })).data;
      console.log(`\nDone. ${client.client_id} now has: ${say(done)}.`);
    } else {
      const role = await theRole();
      if ((await prompt.ask('Register it? (yes/no)')) !== 'yes') throw new Error('stopped');

      const { membership_id: owner_membership_id } = await call('GET', '/v1/auth/session');
      const wanted = { name: CLIENT_NAME, purpose: PURPOSE, owner_membership_id, public_jwk };
      const client = await call('POST', '/v1/service-clients', wanted);
      try {
        const role_assignments = [{ role_id: role.id, scope_type: 'tenant' }];
        await call('PUT', `/v1/service-clients/${client.id}/grants`, { role_assignments });
      } catch (error) {
        // a client without its role is of no use: end it, so that nothing half made is left
        const tidy = { headers: { 'if-match': client.etag }, always: true };
        await call('POST', `/v1/service-clients/${client.id}/disable`, undefined, tidy);
        throw error;
      }
      console.log(`\nDone. Send this client id to the partner: ${client.client_id}`);
    }
  } finally {
    prompt.close();
    if (cookie)
      await call('POST', '/v1/auth/logout', undefined, { always: true }).then(
        () => console.log('Signed out.'),
        () => console.error('Signing out did not work: sign out in the staff web app.'),
      );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(`\n${error.message}`);
      process.exit(1);
    },
  );
