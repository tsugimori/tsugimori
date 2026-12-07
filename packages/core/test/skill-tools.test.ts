import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { adapterId, chat, fixture, inbound } from './fixtures/gateway.ts';

const skill = (name: string, tools: string | undefined, body: string) =>
  `---\nname: ${name}\ndescription: Use for ${name}.\n${
    tools === undefined ? '' : `tools: ${tools}\n`
  }---\n${body}\n`;

test(
  'attaches a declared skill to the first result of its tools in a turn',
  { timeout: 10_000 },
  async (t) => {
    const files = {
      'skills/jobs/SKILL.md': skill(
        'jobs',
        'job.list, schedule.list, WebSearch',
        'Jobs procedure',
      ),
      'skills/shadowed/SKILL.md': skill(
        'shadowed',
        'job.list',
        'Workspace copy',
      ),
      [`chats/${adapterId}/${chat.chatId}/skills/shadowed/SKILL.md`]: skill(
        'shadowed',
        undefined,
        'Chat copy without tools',
      ),
      [`chats/${adapterId}/${chat.chatId}/skills/room/SKILL.md`]: skill(
        'room',
        'job.list',
        'Room procedure',
      ),
      'skills/read-first/SKILL.md': skill(
        'read-first',
        'history.chats',
        'Already read',
      ),
      'skills/search/SKILL.md': skill('search', 'WebSearch', 'Search tips'),
    };
    const results: Record<string, unknown> = {};
    const f = await fixture(t, async function* (request: AgentRequest, io) {
      const id = request.context.at(-1)!.message!.id;
      const call = (name: string, args: unknown = {}) =>
        request.tools.find((tool) => tool.name === name)!.run(args);
      if (id === 'first') {
        results.read = await call('guide.read', {
          path: 'skills/read-first/SKILL.md',
        });
        results.firstJobs = await call('job.list');
        results.secondJobs = await call('job.list');
        results.schedules = await call('schedule.list');
        results.history = await call('history.chats');
        results.undeclared = await call('job.get', { jobId: 'missing' }).catch(
          (error: unknown) => error,
        );
        results.native = await io.toolSkills?.('WebSearch');
        results.nativeAgain = await io.toolSkills?.('WebSearch');
        results.nativeUndeclared = await io.toolSkills?.('Read');
      } else {
        results.nextTurn = await call('job.list');
      }
      yield { type: 'text.final', text: 'Done.' };
    });
    const workspace = dirname(f.path);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(workspace, path)), { recursive: true });
      await writeFile(join(workspace, path), text);
    }

    await f.platform.emit(inbound('first', 'List my jobs'));
    await f.gateway.idle();

    const firstJobs = results.firstJobs as {
      result: unknown;
      skills: { content: string; path: string }[];
    };
    assert.deepEqual(
      firstJobs.skills.map(({ path }) => path).sort(),
      ['skills/jobs/SKILL.md', 'skills/room/SKILL.md'],
      'chat skills resolve first and a chat copy without tools replaces the workspace skill',
    );
    assert.deepEqual(
      firstJobs.skills.find(({ path }) => path === 'skills/room/SKILL.md'),
      {
        path: 'skills/room/SKILL.md',
        content:
          files[`chats/${adapterId}/${chat.chatId}/skills/room/SKILL.md`],
      },
    );
    assert.deepEqual(firstJobs.result, results.secondJobs);
    assert.equal(
      (results.secondJobs as object | undefined) &&
        'skills' in (results.secondJobs as object),
      false,
      'a second call of the same tool gets no skill',
    );
    assert.equal(
      'skills' in (results.schedules as object),
      false,
      'a skill already attached this turn is not attached again',
    );
    assert.equal(
      'skills' in (results.history as object),
      false,
      'a skill read with guide.read is not attached',
    );
    assert.equal(
      results.undeclared instanceof Error ||
        !('skills' in (results.undeclared as object)),
      true,
    );
    assert.equal(
      results.native,
      `Skill skills/search/SKILL.md covers WebSearch. Follow it:\n\n${files['skills/search/SKILL.md']}`,
      'a built-in tool gets the unread skills that declare it',
    );
    assert.equal(results.nativeAgain, undefined);
    assert.equal(results.nativeUndeclared, undefined);

    const task = f.gateway.admin.chat(chat)?.tasks[0];
    assert.ok(task);
    const recorded = f.store
      .taskToolCalls([task.id])
      .find(({ name }) => name === 'job.list');
    assert.match(recorded?.result ?? '', /Jobs procedure/);

    await f.platform.emit(inbound('second', 'List them again'));
    await f.gateway.idle();
    assert.equal(
      (results.nextTurn as { skills?: unknown[] }).skills?.length,
      2,
      'a new turn attaches again',
    );
  },
);
