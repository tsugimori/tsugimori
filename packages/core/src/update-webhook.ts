import type { IncomingMessage, ServerResponse } from 'node:http';

import { createHmac, timingSafeEqual } from 'node:crypto';

const maxBodySize = 25 * 1024 * 1024;

export function updateWebhook(
  branch: string,
  secret: string,
  check: () => Promise<unknown>,
) {
  return (request: IncomingMessage, response: ServerResponse) => {
    void handle().catch(() => {
      if (!response.headersSent) response.writeHead(503).end();
    });

    async function handle() {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const signature = request.headers['x-hub-signature-256'];
      if (
        typeof signature !== 'string' ||
        !/^sha256=[a-f0-9]{64}$/.test(signature)
      ) {
        response.writeHead(401).end();
        return;
      }
      const digest = createHmac('sha256', secret);
      let length = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxBodySize) {
          response.writeHead(413, { connection: 'close' }).end();
          return;
        }
        digest.update(chunk);
        chunks.push(chunk);
      }
      if (
        !timingSafeEqual(
          digest.digest(),
          Buffer.from(signature.slice(7), 'hex'),
        )
      ) {
        response.writeHead(401).end();
        return;
      }
      if (request.headers['x-github-event'] !== 'push') {
        response.writeHead(204).end();
        return;
      }
      let payload: { deleted?: boolean; ref?: string } | null;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (payload?.ref !== 'refs/heads/' + branch || payload.deleted) {
        response.writeHead(204).end();
        return;
      }
      await check();
      response.writeHead(202).end();
    }
  };
}
