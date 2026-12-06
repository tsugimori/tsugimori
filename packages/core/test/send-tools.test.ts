import type { PlatformAdapter } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sendTools } from '../src/send-tools.ts';

function fileDescription(files: PlatformAdapter['capabilities']['files']) {
  const adapter: PlatformAdapter = {
    id: 'chat',
    kind: 'chat',
    capabilities: { files },
    async start() {},
    async stop() {},
    async send() {
      return { messageId: '1' };
    },
    async sendFile() {
      return { messageId: '1' };
    },
  };
  const deps = {
    backend: () => undefined,
  } as unknown as Parameters<typeof sendTools>[0];
  return sendTools(deps, adapter).find(({ name }) => name === 'send.file')
    ?.description;
}

test('send.file describes the file kinds the platform declares', () => {
  assert.match(
    fileDescription({ maxBytes: 1024 }) ?? '',
    /^Send files or MP4 videos to this chat/u,
  );
  assert.match(
    fileDescription({ maxBytes: 1024, mp4Only: true }) ?? '',
    /^Send MP4 videos to this chat/u,
  );
});
