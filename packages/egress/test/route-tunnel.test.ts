import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { RouteTunnels } from '../src/route-tunnel.ts';
import { fakeRoute } from './fixtures/route.ts';

const addresses = ['1.1.1.1'] as const;

test(
  'route starts lazily once for concurrent users, survives while busy, idles, and restarts after exit',
  { timeout: 6_000 },
  async (t) => {
    const fake = await fakeRoute(t);
    const events: Parameters<
      ConstructorParameters<typeof RouteTunnels>[0]
    >[0][] = [];
    const idle = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    const tunnels = new RouteTunnels((entry) => {
      events.push(entry);
      if (entry.reason === 'idle') idle.resolve();
      if (entry.reason === 'exit') exited.resolve();
    }, 50);
    t.after(() => tunnels.close());
    let refreshes = 0;
    const unsubscribe = tunnels.onRefresh(() => refreshes++);
    await tunnels.configure({ tpe: fake.config() });
    assert.equal(refreshes, 1);
    unsubscribe();
    const route = tunnels.route('tpe')!;
    assert.deepEqual(await fake.records(), []);
    const signal = new AbortController().signal;
    const [first, second] = await Promise.all([
      route.connect(addresses, 443, signal),
      route.connect(addresses, 80, signal),
    ]);
    const closes = Promise.all([once(first, 'close'), once(second, 'close')]);
    assert.deepEqual(
      (await fake.records()).filter((line) => line.startsWith('start')),
      ['start fake'],
    );
    await delay(100);
    assert.equal(first.destroyed, false);
    assert.equal(second.destroyed, false);
    first.destroy();
    second.destroy();
    await closes;
    await idle.promise;
    assert.deepEqual(events.slice(0, 2), [
      {
        level: 'info',
        event: 'browser.route_started',
        route: 'tpe',
        reason: 'connection',
        code: null,
      },
      {
        level: 'info',
        event: 'browser.route_stopped',
        route: 'tpe',
        reason: 'idle',
        code: 0,
        bytes: 4096,
      },
    ]);
    const restarted = await route.connect(addresses, 443, signal);
    const restartedClose = once(restarted, 'close');
    restarted.write('exit');
    await restartedClose;
    await exited.promise;
    assert.equal(events.at(-1)?.reason, 'exit');
    assert.equal(events.at(-1)?.code, 17);
    const replacement = await route.connect(addresses, 443, signal);
    const replacementClose = once(replacement, 'close');
    await tunnels.close();
    await replacementClose;
    assert.equal(refreshes, 1);
    assert.equal(events.at(-1)?.reason, 'shutdown');
    assert.deepEqual(
      (await fake.records()).filter((line) => line.startsWith('start')),
      ['start fake', 'start fake', 'start fake'],
    );
    assert.doesNotMatch(
      JSON.stringify(events),
      /private-command-output|--eval/,
    );
  },
);

test(
  'route start failures back off after three failures in five minutes',
  { timeout: 6_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const fake = await fakeRoute(t);
    const tunnels = new RouteTunnels(() => {});
    t.after(() => tunnels.close());
    await tunnels.configure({ tpe: fake.config('startup-failure') });
    const route = tunnels.route('tpe')!;
    const signal = new AbortController().signal;
    const use = () =>
      assert.rejects(
        route.connect(addresses, 443, signal),
        /route "tpe" is unavailable/,
      );
    for (let attempt = 0; attempt < 5; attempt++) await use();
    assert.deepEqual(await fake.records(), Array(3).fill('start fake'));
    t.mock.timers.tick(5 * 60_000 - 1);
    await use();
    assert.equal((await fake.records()).length, 3);
    t.mock.timers.tick(1);
    await use();
    assert.equal((await fake.records()).length, 4);
  },
);

test(
  'route reload keeps identical processes and stops changed or removed ones',
  { timeout: 6_000 },
  async (t) => {
    const fake = await fakeRoute(t);
    const reasons: string[] = [];
    const tunnels = new RouteTunnels((entry) => {
      if (entry.event === 'browser.route_stopped') reasons.push(entry.reason!);
    });
    t.after(() => tunnels.close());
    await tunnels.configure({ tpe: fake.config() });
    const route = tunnels.route('tpe')!;
    const signal = new AbortController().signal;
    const socket = await route.connect(addresses, 443, signal);
    await tunnels.configure({ tpe: fake.config() });
    assert.equal(socket.destroyed, false);
    const closed = once(socket, 'close');
    const configChanged = tunnels.configure({
      tpe: fake.config('ready', 'replacement'),
    });
    const replacement = await route.connect(addresses, 443, signal);
    await configChanged;
    await closed;
    assert.deepEqual(reasons, ['config_changed']);
    assert.deepEqual(
      (await fake.records()).filter((line) => !line.startsWith('connect')),
      ['start fake', 'term fake', 'start replacement'],
    );
    const removed = once(replacement, 'close');
    await tunnels.configure();
    await removed;
    await assert.rejects(
      route.connect(addresses, 443, signal),
      /route "tpe" is unavailable/,
    );
    assert.deepEqual(reasons, ['config_changed', 'config_changed']);
  },
);

test(
  'a route command that cannot start logs the spawn error',
  { timeout: 6_000 },
  async (t) => {
    const fake = await fakeRoute(t);
    const events: Parameters<
      ConstructorParameters<typeof RouteTunnels>[0]
    >[0][] = [];
    const tunnels = new RouteTunnels((entry) => events.push(entry));
    t.after(() => tunnels.close());
    await tunnels.configure({
      tpe: {
        ...fake.config(),
        command: ['/nonexistent/route-command', '--token=private'],
      },
    });
    await assert.rejects(
      tunnels
        .route('tpe')!
        .connect(addresses, 443, new AbortController().signal),
      /route "tpe" is unavailable/,
    );
    const stopped = events.find(
      ({ event }) => event === 'browser.route_stopped',
    );
    assert.equal(stopped?.level, 'error');
    assert.equal(stopped?.reason, 'start_failed');
    assert.match(
      String(stopped?.error),
      /^Error: spawn \/nonexistent\/route-command ENOENT \[[^\n]*code ENOENT[^\n]*\]\n\s+at /,
    );
    assert.doesNotMatch(String(stopped?.error), /token=private/);
  },
);
