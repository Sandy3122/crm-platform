// For an administrator of the clinic, on their own computer: registers a partner's client and gives it one role. It signs in as you,
// keeps the session only in memory, and signs out at the end. Type your codes only here; never send them to anybody.
// Run: API_URL=... PUBLIC_KEY_FILE=client-public.json CLIENT_NAME=... PURPOSE=... ROLE=... node register-client.mjs
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const { API_URL, PUBLIC_KEY_FILE, CLIENT_NAME, PURPOSE, ROLE } = process.env;
if (!API_URL || !PUBLIC_KEY_FILE || !CLIENT_NAME || !PURPOSE || !ROLE)
  throw new Error('API_URL, PUBLIC_KEY_FILE, CLIENT_NAME, PURPOSE and ROLE must be set');
const { protocol, hostname, origin } = new URL(API_URL);
if (protocol !== 'https:' && hostname !== '127.0.0.1') throw new Error('API_URL must start with https://');

let cookie;
let csrfToken;
async function call(method, path, body, headers = {}) {
  const response = await fetch(origin + path, {
    method,
    redirect: 'error',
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
  return answer;
}

const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
async function ask(question) {
  process.stdout.write(`${question}: `);
  return ((await lines.next()).value ?? '').trim();
}

/** Signs in with the code from the e-mail. Who works for several clinics chooses one. */
async function signIn() {
  const email = await ask('Your e-mail address');
  await call('POST', '/v1/auth/code', { email });
  const code = await ask('The code from the e-mail');
  let session = await call('POST', '/v1/auth/session', { email, code });
  if (session.status === 'choose_tenant') {
    const tenant_id = await ask(`The id of the clinic, one of ${session.tenant_ids.join(', ')}`);
    session = await call('POST', '/v1/auth/session', { email, code, tenant_id });
  }
  csrfToken = session.csrf_token;
}

try {
  const public_jwk = JSON.parse(readFileSync(PUBLIC_KEY_FILE, 'utf8'));
  await signIn();
  await call('POST', '/v1/me/second-factor/verify', {
    code: await ask('The code of your authenticator app'),
  });

  // look the role up first, so that a wrong name leaves nothing behind
  const roles = (await call('GET', '/v1/roles')).data;
  const role = roles.find((r) => r.name === ROLE);
  if (!role) throw new Error(`no role "${ROLE}". There are: ${roles.map((r) => r.name).join(', ')}`);
  console.log(
    `\nThe role "${ROLE}" lets the client do this: ${role.permissions.map((p) => p.key).join(', ')}`,
  );
  if ((await ask('Go on? (yes/no)')) !== 'yes') throw new Error('stopped, nothing was registered');

  const { membership_id: owner_membership_id } = await call('GET', '/v1/auth/session');
  const client = await call('POST', '/v1/service-clients', {
    name: CLIENT_NAME,
    purpose: PURPOSE,
    owner_membership_id,
    public_jwk,
  });
  try {
    const role_assignments = [{ role_id: role.id, scope_type: 'tenant' }];
    await call('PUT', `/v1/service-clients/${client.id}/grants`, { role_assignments });
  } catch (error) {
    // a client without its role is of no use: end it, so that nothing half made is left
    await call('POST', `/v1/service-clients/${client.id}/disable`, undefined, { 'if-match': client.etag });
    throw error;
  }
  console.log(`\nDone. Send this client id to the partner: ${client.client_id}`);
} catch (error) {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
} finally {
  if (cookie) await call('POST', '/v1/auth/logout').catch(() => console.error('Signing out did not work.'));
  input.close();
}
