// A webhook receiver: checks the signature, drops repeats, answers at once and does the work afterwards.
import { createServer } from 'node:http';
import { verifyWebhook } from './verify-webhook.mjs';

const MAX_BODY_BYTES = 64 * 1024;

/**
 * endpointId and keys: see verify-webhook.mjs. `keys` is a function, so that a new key works without a restart.
 * seen(webhookId) and remember(webhookId): your list of ids that are done. Keep an id for 30 days.
 * onChange(entry): puts the work in a queue, for example "run the sync now". It must be quick, and doing it twice must do
 * no harm: the id is saved only after it worked, so that a failure here is sent again and not lost.
 */
export function createReceiver({ endpointId, keys, seen, remember, onChange, now = Date.now }) {
  return createServer(async (request, response) => {
    const answer = (status) => response.writeHead(status).end();
    try {
      if (request.method !== 'POST') return answer(405);
      const parts = [];
      let size = 0;
      for await (const part of request) {
        size += part.length;
        if (size > MAX_BODY_BYTES) return answer(413);
        parts.push(part);
      }
      const rawBody = Buffer.concat(parts);
      const { headers } = request;
      if (!verifyWebhook({ headers, rawBody, endpointId, keys: keys(), now: now() })) return answer(401);

      const message = JSON.parse(rawBody.toString('utf8'));
      if (message.type === 'webhook.ping') return answer(204);
      const id = headers['webhook-id'];
      if (!(await seen(id))) {
        await onChange(message.data);
        await remember(id);
      }
      return answer(204);
    } catch {
      return answer(500); // the CRM sends it again later
    }
  });
}
