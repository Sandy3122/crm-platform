// Your first call: gets a token and shows the first Contacts. It prints ids only, because names are personal data.
// Run: API_URL=... TOKEN_URL=... CLIENT_ID=... PRIVATE_KEY_FILE=client-key.pem node first-call.mjs
import { readFileSync } from 'node:fs';
import { ApiClient } from './client.mjs';

const { API_URL, TOKEN_URL, CLIENT_ID, PRIVATE_KEY_FILE } = process.env;
const api = new ApiClient({
  apiUrl: API_URL,
  tokenUrl: TOKEN_URL,
  clientId: CLIENT_ID,
  privateKeyPem: readFileSync(PRIVATE_KEY_FILE, 'utf8'),
});

const { body } = await api.request('GET', '/v1/contacts?limit=5');
for (const contact of body.data) console.log(contact.id);
