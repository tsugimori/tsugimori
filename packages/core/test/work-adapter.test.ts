import type { Store } from '@tsugimori/storage';

import { type PlatformAdapter, SendFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Outbound } from '../src/outbound.ts';

import {
  mirrorAttachment,
  mirrorId,
  WorkAdapter,
} from '../src/work-adapter.ts';

function platform(
  id: string,
  options: { download?: boolean; images?: boolean } = {},
): PlatformAdapter {
  return {
    id,
    kind: 'fake',
    capabilities: options.images ? { images: { maxBytes: 1_000 } } : {},
    send: () => Promise.resolve({ messageId: '1' }),
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    ...(options.images && {
      sendImage: () => Promise.resolve({ messageId: '2' }),
    }),
    ...(options.download && {
      downloadAttachment: (attachment) =>
        Promise.resolve({
          bytes: new TextEncoder().encode(`${id}:${attachment.fileId}`),
          mime: 'image/png',
        }),
    }),
  };
}

function adapter(platforms: PlatformAdapter[]) {
  return new WorkAdapter({
    adapter: (id) => platforms.find((entry) => entry.id === id),
    adapters: () => platforms,
    outbound: {} as Outbound,
    ownerChat: () => undefined,
    store: {} as Store,
  });
}

test('the work adapter claims media only when every platform has it', () => {
  const both = adapter([
    platform('a', { images: true, download: true }),
    platform('b', { images: true, download: true }),
  ]);
  assert.deepEqual(both.capabilities.images, { maxBytes: 1_000 });
  assert.ok(both.sendImage);
  assert.ok(both.downloadAttachment);

  const mixed = adapter([
    platform('a', { images: true, download: true }),
    platform('b'),
  ]);
  assert.equal(mixed.capabilities.images, undefined);
  assert.equal(mixed.sendImage, undefined);
  assert.equal(mixed.downloadAttachment, undefined);
  assert.equal(mixed.sendFile, undefined);
});

test('mirrored attachments download from their own platform', async () => {
  const work = adapter([
    platform('telegram-main', { download: true }),
    platform('line', { download: true }),
  ]);
  const attachment = mirrorAttachment('telegram-main', {
    index: 0,
    kind: 'image',
    fileId: 'file/42',
  });
  assert.equal(attachment.fileId, 'telegram-main/file/42');
  const content = await work.downloadAttachment!(
    attachment,
    AbortSignal.timeout(1_000),
  );
  assert.equal(
    new TextDecoder().decode(content.bytes),
    'telegram-main:file/42',
  );
});

test('the work adapter claims buttons and rich text only when every platform has them', () => {
  const telegram = {
    ...platform('tg'),
    capabilities: { inlineButtons: true, maxInlineButtons: 8, richText: true },
  };
  const line = {
    ...platform('line'),
    capabilities: { inlineButtons: true, maxInlineButtons: 4 },
  };
  const teams = platform('teams');
  const one = adapter([telegram]).capabilities;
  assert.equal(one.inlineButtons, true);
  assert.equal(one.maxInlineButtons, 8);
  assert.equal(one.richText, true);
  const two = adapter([telegram, line]).capabilities;
  assert.equal(two.maxInlineButtons, 4);
  assert.equal(two.richText, false);
  assert.equal(
    adapter([telegram, teams]).capabilities.inlineButtons,
    undefined,
  );
});

test('review3 #2: a ticket’s work adapter has its origin platform’s capabilities', () => {
  const telegram = {
    ...platform('tg', { images: true }),
    capabilities: {
      images: { maxBytes: 1_000 },
      inlineButtons: true,
      maxInlineButtons: 8,
      richText: true,
    },
  };
  const teams = platform('teams');
  const origins: Record<number, string | null> = {
    1: 'tg',
    2: 'teams',
    3: null,
  };
  const work = new WorkAdapter({
    adapter: (id) => [telegram, teams].find((entry) => entry.id === id),
    adapters: () => [telegram, teams],
    outbound: {} as Outbound,
    ownerChat: () => ({ adapterId: 'tg', chatId: 'owner' }),
    store: {
      getTicket: (id: number) =>
        id in origins ? { originAdapterId: origins[id] } : undefined,
    } as unknown as Store,
  });
  // The shared instance stays the intersection of every platform.
  assert.equal(work.capabilities.inlineButtons, undefined);
  assert.equal(work.sendImage, undefined);
  const tg = work.forTicket(1);
  assert.equal(tg.capabilities.inlineButtons, true);
  assert.equal(tg.capabilities.maxInlineButtons, 8);
  assert.equal(tg.capabilities.richText, true);
  assert.deepEqual(tg.capabilities.images, { maxBytes: 1_000 });
  assert.ok(tg.sendImage);
  const other = work.forTicket(2).capabilities;
  assert.equal(other.inlineButtons, undefined);
  assert.equal(other.images, undefined);
  // A ticket without an origin uses the owner's DM platform.
  assert.equal(work.forTicket(3).capabilities.inlineButtons, true);
});

test('review4 #4: a ticket turn has the capabilities of the platform it replies to', async () => {
  const telegram = {
    ...platform('tg', { images: true }),
    capabilities: {
      images: { maxBytes: 1_000 },
      inlineButtons: true,
      richText: true,
    },
  };
  const teams = platform('teams');
  const work = new WorkAdapter({
    adapter: (id) => [telegram, teams].find((entry) => entry.id === id),
    adapters: () => [telegram, teams],
    outbound: {} as Outbound,
    ownerChat: () => undefined,
    store: {
      deliveryAddress: () => ({ chatId: 'native' }),
      getTicket: () => ({ originAdapterId: 'tg', originChatId: 'group' }),
    } as unknown as Store,
  });
  // A Telegram ticket replying to a Teams message gets Teams' capabilities.
  const toTeams = work.forTicket(1, 'teams');
  assert.equal(toTeams.capabilities.inlineButtons, undefined);
  assert.equal(toTeams.sendImage, undefined);
  // A turn that claims images but replies on a platform without them fails
  // as an undelivered send instead of crashing.
  const toTelegram = work.forTicket(1, 'tg');
  await assert.rejects(
    toTelegram.sendImage!(
      {
        chatId: '1',
        replyTo: mirrorId({ adapterId: 'teams', chatId: 'dm', messageId: '9' }),
      } as Parameters<NonNullable<PlatformAdapter['sendImage']>>[0],
      AbortSignal.timeout(1_000),
    ),
    (error) =>
      error instanceof SendFailure &&
      /teams cannot send/u.test(String(error.cause)),
  );
});
