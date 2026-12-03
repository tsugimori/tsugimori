import type { ChatRef } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';

import { matchesBrowserDomain } from './browser-network.ts';
import { writeProtectedWorkspaceFile } from './workspace-files.ts';

export const sandboxEgressFilename = 'sandbox-egress.json';

export function normalizeSandboxDomain(value: string) {
  const wildcard = value.startsWith('*.');
  const name = wildcard ? value.slice(2) : value;
  const host = /^[\p{L}\p{M}\p{N}.-]+$/u.test(name)
    ? domainToASCII(name).replace(/\.$/u, '')
    : '';
  if (
    host.length > 253 ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u.test(
      host,
    ) ||
    /^\d+$/.test(host.slice(host.lastIndexOf('.') + 1))
  )
    throw new ToolFailure(
      'Expected a hostname or a domain wildcard such as example.com or *.example.com',
    );
  return wildcard ? '*.' + host : host;
}

export function sandboxDomains(values: readonly string[]) {
  return [...new Set(values.map(normalizeSandboxDomain))];
}

export function coversSandboxDomain(allowed: string, requested: string) {
  if (allowed.startsWith('*.'))
    return matchesBrowserDomain(
      requested.startsWith('*.') ? requested.slice(2) : requested,
      allowed.slice(2),
    );
  return allowed === requested.replace(/\.$/u, '');
}

interface EgressConfig {
  chats: (ChatRef & { domains: string[] })[];
  global: string[];
}

export class SandboxEgress {
  readonly #path: string;

  constructor(workspace: string) {
    this.#path = join(workspace, sandboxEgressFilename);
  }

  #read(): EgressConfig {
    try {
      const fd = openSync(
        this.#path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let contents: string;
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1) throw new Error();
        contents = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
      const { global, chats } = JSON.parse(contents) as EgressConfig;
      if (!Array.isArray(global) || !Array.isArray(chats)) throw new Error();
      const seen = new Set<string>();
      return {
        global: sandboxDomains(global),
        chats: chats.map(({ adapterId, chatId, domains }) => {
          if (
            typeof adapterId !== 'string' ||
            typeof chatId !== 'string' ||
            !Array.isArray(domains)
          )
            throw new Error();
          const key = JSON.stringify([adapterId, chatId]);
          if (seen.has(key)) throw new Error();
          seen.add(key);
          return { adapterId, chatId, domains: sandboxDomains(domains) };
        }),
      };
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT' &&
        'path' in error &&
        error.path === this.#path
      )
        return { global: [], chats: [] };
      throw new ToolFailure('Invalid sandbox egress configuration');
    }
  }

  #chat(config: EgressConfig, chat: ChatRef) {
    return config.chats.find(
      ({ adapterId, chatId }) =>
        adapterId === chat.adapterId && chatId === chat.chatId,
    );
  }

  #write(config: EgressConfig) {
    config.chats = config.chats.filter(({ domains }) => domains.length);
    writeProtectedWorkspaceFile(
      this.#path,
      JSON.stringify(config, null, 2) + '\n',
    );
  }

  domains(chat: ChatRef) {
    const config = this.#read();
    return {
      global: config.global,
      chat: this.#chat(config, chat)?.domains ?? [],
    };
  }

  uncovered(chat: ChatRef, requested: readonly string[]) {
    const { global, chat: local } = this.domains(chat);
    const allowed = [...global, ...local];
    return requested.filter(
      (domain) => !allowed.some((entry) => coversSandboxDomain(entry, domain)),
    );
  }

  grant(
    { adapterId, chatId }: ChatRef,
    scope: 'chat' | 'all',
    domains: readonly string[],
  ) {
    const config = this.#read();
    const approved = sandboxDomains(domains);
    const merged = (previous: string[]) => [
      ...new Set([...previous, ...approved]),
    ];
    if (scope === 'all') config.global = merged(config.global);
    else {
      const local = this.#chat(config, { adapterId, chatId });
      if (local) local.domains = merged(local.domains);
      else config.chats.push({ adapterId, chatId, domains: approved });
    }
    this.#write(config);
  }

  remove(chat: ChatRef, scope: 'chat' | 'all', domain: string) {
    const config = this.#read();
    const domains =
      scope === 'all' ? config.global : this.#chat(config, chat)?.domains;
    const index = domains?.indexOf(domain) ?? -1;
    if (!domains || index === -1) return false;
    domains.splice(index, 1);
    this.#write(config);
    return true;
  }
}
