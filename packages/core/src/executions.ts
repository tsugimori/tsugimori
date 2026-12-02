import type {
  AgentInstanceConfig,
  ChatRef,
  ExecBackend,
  ExecScope,
  ExecSession,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { Store, WorkspaceSettings } from '@tsugimori/storage';

import {
  agentHome,
  chatMemoryDirectory,
  platformHomes,
  pluginHomes,
  previewHomes,
  ToolFailure,
  webhookHomes,
} from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { permissionsFilename } from './operators.ts';
import { writeWorkspaceSettings } from './workspace-files.ts';

const string = { type: 'string', minLength: 1 };
const setting = { ...string, maxLength: 128 };
const file = { ...string, maxLength: 1024 };
const port = { type: 'integer', minimum: 1, maximum: 65_535 };
function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', additionalProperties: false, properties, required };
}

export function sandboxScope(
  workspace: string,
  workdir: string,
  denyRead: string[] = [],
  agents: readonly AgentInstanceConfig[] = [],
  pluginPaths: readonly string[] = [],
): ExecScope {
  const home = homedir();
  return {
    workdir,
    writable: [workdir],
    network: 'none',
    references: join(workspace, 'references'),
    denyRead: [
      ...['.ssh', '.cloudflared', '.codex', '.claude', '.aws'].map((name) =>
        join(home, name),
      ),
      join(workspace, '.env'),
      join(workspace, chatMemoryDirectory),
      join(workspace, permissionsFilename),
      join(workspace, 'data', '.remove'),
      join(workspace, 'data', 'backups'),
      join(workspace, 'agents'),
      ...pluginPaths,
      resolve(workspace, '..', 'runtime', 'browser'),
      platformHomes(workspace),
      pluginHomes(workspace),
      previewHomes(workspace),
      webhookHomes(workspace),
      ...agents.map(({ id }) => agentHome(workspace, id)),
      ...agents.flatMap((agent) =>
        ['codexHome', 'claudeHome'].flatMap((key) => {
          const value = agent.options?.[key];
          return typeof value === 'string' ? [resolve(workspace, value)] : [];
        }),
      ),
      ...['.git', '.env', '.codex', '.claude', chatMemoryDirectory].map(
        (name) => join(workdir, name),
      ),
      ...denyRead.map((path) =>
        path.startsWith('~/')
          ? resolve(home, path.slice(2))
          : resolve(workspace, path),
      ),
    ],
  };
}

interface Dependencies {
  backend(): ExecBackend | undefined;
  invalidateSession(chat: ChatRef): void;
  recordWorkspace(): boolean;
  scope(workdir: string): ExecScope;
  store: Store;
  workdir(chat: ChatRef): Promise<string>;
}

type SessionEntry = {
  adapterId: string;
  scope: ExecScope;
  session: Promise<ExecSession>;
};

export class Executions {
  readonly #deps: Dependencies;
  readonly #sessions = new Map<string, SessionEntry>();
  #closed = false;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  get enabled() {
    return Boolean(this.#deps.backend());
  }

  async #get(chat: ChatRef, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#closed) throw new ToolFailure('Execution is stopping');
    const backend = this.#deps.backend();
    if (!backend) throw new ToolFailure('No execution backend is configured');
    const workdir = await this.#deps.workdir(chat);
    signal.throwIfAborted();
    if (this.#closed) throw new ToolFailure('Execution is stopping');
    // Mount the reserved directories even if the first memory write happens later.
    for (const name of ['.git', chatMemoryDirectory])
      await mkdir(join(workdir, name), { recursive: true, mode: 0o700 });
    const scope = this.#deps.scope(workdir);
    const key = JSON.stringify([chat.adapterId, chat.chatId]);
    const current = this.#sessions.get(key);
    if (current) {
      if (JSON.stringify(current.scope) !== JSON.stringify(scope))
        throw new ToolFailure(
          'Sandbox permissions changed. Stop this chat execution session first.',
        );
      return current.session;
    }
    const session = backend.start(scope);
    this.#sessions.set(key, { adapterId: chat.adapterId, scope, session });
    try {
      return await session;
    } catch (error) {
      if (this.#sessions.get(key)?.session === session)
        this.#sessions.delete(key);
      throw error;
    }
  }

  async endpoint(chat: ChatRef, port: number) {
    const found = this.#sessions.get(
      JSON.stringify([chat.adapterId, chat.chatId]),
    );
    if (!found)
      throw new ToolFailure('No running execution session in this chat');
    return (await found.session).exposePort(port);
  }

  async stop(adapters?: ReadonlySet<string>) {
    if (!adapters) this.#closed = true;
    await Promise.allSettled(
      [...this.#sessions.entries()]
        .filter(([, entry]) => !adapters || adapters.has(entry.adapterId))
        .map(([key, entry]) => this.#stopEntry(key, entry)),
    );
  }

  async stopChat({ adapterId, chatId }: ChatRef) {
    const key = JSON.stringify([adapterId, chatId]);
    const entry = this.#sessions.get(key);
    if (!entry) return false;
    await this.#stopEntry(key, entry);
    return true;
  }

  async stopTask(
    { adapterId, chatId }: ChatRef,
    taskId: string,
    taskOnly: boolean,
  ) {
    const key = JSON.stringify([adapterId, chatId]);
    const entry = this.#sessions.get(key);
    if (!entry) return;
    const [session] = await Promise.allSettled([entry.session]);
    if (session.status === 'fulfilled') {
      if (session.value.stopTask) await session.value.stopTask(taskId);
      // A chat-wide session shutdown would also stop other tasks.
      else if (!taskOnly) await this.#stopEntry(key, entry);
    }
  }

  async #stopEntry(key: string, entry: SessionEntry) {
    if (this.#sessions.get(key) !== entry) return;
    this.#sessions.delete(key);
    const [session] = await Promise.allSettled([entry.session]);
    if (session.status === 'fulfilled') await session.value.stop();
  }

  workspaceTools(): ToolDefinition[] {
    return [
      {
        name: 'workspace.configure',
        description:
          'Set this chat’s default agent, model or thinking after linked owner approval; omit fields to clear previous defaults.',
        schema: object(
          { agentId: setting, model: setting, thinking: setting },
          [],
        ),
        permission: {
          action: 'workspace.configure',
          describe: (args) =>
            `Requested chat settings: ${JSON.stringify(args)}`,
          resource: (args, { chat }) => ({
            type: 'project',
            id: createHash('sha256')
              .update(JSON.stringify([chat, args]))
              .digest('hex'),
          }),
        },
        run: async (args, task) => {
          task.signal.throwIfAborted();
          const settings = args as WorkspaceSettings;
          const workdir = await this.#deps.workdir(task.chat);
          await writeWorkspaceSettings(
            workdir,
            JSON.stringify(settings, null, 2) + '\n',
            task.principal.userId,
            this.#deps.recordWorkspace(),
          );
          this.#deps.store.setWorkspaceSettings(task.chat, settings);
          this.#deps.store.clearSession(task.chat);
          this.#deps.invalidateSession(task.chat);
          return settings;
        },
      },
    ];
  }

  tools(): ToolDefinition[] {
    const session = (task: ToolContext) => this.#get(task.chat, task.signal);
    return [
      {
        name: 'exec.run',
        description:
          'Run a command in the chat sandbox. /references holds read-only shared reference files listed in AGENTS.md. Supply backgroundPort to start a persistent HTTP service listening on that port inside the sandbox. Use argv instead of a shell command string.',
        schema: object(
          {
            cmd: {
              type: 'array',
              minItems: 1,
              maxItems: 128,
              items: { type: 'string', maxLength: 4096 },
            },
            timeoutMs: { type: 'integer', minimum: 1, maximum: 300_000 },
            backgroundPort: port,
          },
          ['cmd'],
        ),
        run: async (args, task) => {
          const { cmd, timeoutMs, backgroundPort } = args as {
            backgroundPort?: number;
            cmd: string[];
            timeoutMs?: number;
          };
          return (await session(task)).run(cmd, {
            timeoutMs,
            backgroundPort,
            signal: task.signal,
            taskId: task.taskId,
          });
        },
      },
      {
        name: 'exec.read',
        description:
          'Read a UTF-8 file in the conversation workspace, including skill files.',
        schema: object({ path: file }, ['path']),
        run: async (args, task) =>
          Buffer.from(
            await (
              await session(task)
            ).readFile((args as { path: string }).path, task),
          ).toString('utf8'),
      },
      {
        name: 'exec.write',
        description:
          'Write a UTF-8 file inside the conversation workspace. Use workspace.configure for agent settings.',
        schema: object(
          { path: file, text: { type: 'string', maxLength: 1_000_000 } },
          ['path', 'text'],
        ),
        run: async (args, task) => {
          const { path, text } = args as { path: string; text: string };
          await (await session(task)).writeFile(path, Buffer.from(text), task);
          return { path };
        },
      },
      {
        name: 'exec.stop',
        description:
          'Stop this chat’s execution session and its background services.',
        schema: object({}, []),
        run: async (_args, task) => ({
          stopped: await this.stopChat(task.chat),
        }),
      },
    ];
  }
}
