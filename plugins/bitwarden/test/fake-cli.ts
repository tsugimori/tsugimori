import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import type { CliCommand, CliResult } from '../src/client.ts';

export const saved = {
  client_id: 'fixture-client',
  client_secret: 'fixture-api-secret',
  password: 'fixture-master-password',
};
export const session = 'fixture-session-key';
export const selected = {
  username: 'alice@example.com',
  password: 'fixture-vault-password',
};
export const other = {
  username: 'bob@example.com',
  password: 'other-vault-password',
};
export const itemId = 'selected-item';
export const totp = 'otpauth://totp/fixture?secret=FIXTURETOTPSECRET&period=60';
export const code = 'A2BC3';
export const nextCode = '123456';
export const origin = 'https://example.com';
export const newPassword = 'Fixture-Generated-Pw9!+_';

/**
 * Plays the Bitwarden CLI against files in its data directory: it records
 * every command, refuses overlapping commands, and reads failure switches.
 */
export async function fakeBitwarden({
  args,
  env,
  input = '',
}: Pick<CliCommand, 'args' | 'env' | 'input'>): Promise<CliResult> {
  const [command] = args;
  const data = env.BITWARDENCLI_APPDATA_DIR!;
  const at = (name: string) => path.join(data, name);
  const out: string[] = [];
  const err: string[] = [];
  let failed = false;
  const fail = (message: string) => {
    err.push(message);
    failed = true;
  };
  const lock = at('guard');
  fs.closeSync(fs.openSync(lock, 'wx'));
  const recorded =
    command === 'create' ? [command, args[1], '[encoded]', args[3]] : args;
  fs.appendFileSync(at('commands'), JSON.stringify(recorded) + '\n');
  try {
    // Let an overlapping command run into the guard.
    await setImmediate();
    assert.equal(args.at(-1), '--nointeraction');
    if (command === 'status')
      out.push(JSON.stringify({ status: 'unauthenticated' }));
    if (command === 'login') {
      assert.equal(args[1], '--apikey');
      assert.equal(env.BW_CLIENTID, saved.client_id);
      assert.equal(env.BW_CLIENTSECRET, saved.client_secret);
    }
    if (command === 'unlock') {
      assert.deepEqual(args.slice(1, -1), [
        '--passwordenv',
        'BW_PASSWORD',
        '--raw',
      ]);
      assert.equal(env.BW_PASSWORD, saved.password);
      out.push(session);
    }
    if (
      ['sync', 'list', 'get', 'generate', 'encode', 'create'].includes(command!)
    )
      assert.equal(env.BW_SESSION, session);
    if (command === 'sync' && fs.existsSync(at('sync-fail')))
      fail('Sync failed');
    if (command === 'list') {
      assert.deepEqual(args.slice(1, -1), ['items', '--url', origin]);
      if (fs.existsSync(at('fail'))) {
        fail([...Object.values(saved), session, selected.password].join(' '));
      } else if (fs.existsSync(at('locked'))) {
        fs.unlinkSync(at('locked'));
        fail('Vault is locked');
      } else {
        const items: unknown[] = [
          { id: itemId, login: { ...selected, totp } },
          {
            id: 'other-item',
            login: fs.existsSync(at('secret-username'))
              ? { ...other, username: totp }
              : other,
          },
        ];
        if (fs.existsSync(at('created')))
          items.push(JSON.parse(fs.readFileSync(at('created'), 'utf8')));
        out.push(JSON.stringify(items));
      }
    }
    if (command === 'get') {
      assert.deepEqual(args.slice(1, -1), ['totp', itemId]);
      if (fs.existsSync(at('totp-fail'))) {
        out.push(code);
        fail(totp);
      } else if (fs.existsSync(at('totp-invalid'))) {
        out.push(totp);
      } else {
        out.push(
          fs.existsSync(at('totp-read')) ? nextCode : '  ' + code + '  ',
        );
        fs.writeFileSync(at('totp-read'), '');
      }
    }
    if (command === 'generate') {
      assert.deepEqual(args.slice(1, -1), ['-ulns', '--length', '24']);
      out.push(newPassword);
    }
    if (command === 'encode') {
      assert.equal(args.length, 2);
      const item = JSON.parse(input) as { login: { password: string } };
      assert.equal(item.login.password, newPassword);
      out.push(Buffer.from(input).toString('base64'));
    }
    if (command === 'create') {
      assert.equal(args.length, 4);
      assert.equal(args[1], 'item');
      const item = Buffer.from(args[2]!, 'base64').toString('utf8');
      if (fs.existsSync(at('create-fail'))) {
        fail(args[2]!);
        out.push(item);
      } else {
        fs.writeFileSync(at('created'), item, { flag: 'wx' });
        out.push(item);
      }
    }
  } finally {
    fs.unlinkSync(lock);
  }
  const lines = (values: string[]) =>
    values.map((line) => line + '\n').join('');
  return { failed, stderr: lines(err), stdout: lines(out) };
}

/** An executable `bw` that runs {@link fakeBitwarden} in its own process. */
export const fakeBitwardenScript = `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  const { fakeBitwarden } = await import(${JSON.stringify(pathToFileURL(import.meta.filename).href)});
  const args = process.argv.slice(2);
  const input = args[0] === 'encode' ? fs.readFileSync(0, 'utf8') : '';
  const result = await fakeBitwarden({ args, env: process.env, input });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.failed) process.exitCode = 1;
})();
`;
