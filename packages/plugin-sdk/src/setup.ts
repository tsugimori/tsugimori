import { isAbsolute, join, resolve } from 'node:path';

import type {
  AgentInstanceConfig,
  OutboundMessage,
  PlatformAdapter,
  PlatformInstanceConfig,
  PluginFactoryContext,
  PluginInstanceConfig,
  RunResult,
  SandboxBackend,
  TextEntity,
} from './index.ts';
import type { IngressConfig } from './ingress.ts';

import { pathWithin } from './workspace.ts';

interface CommandInput {
  close(): void;
  write(text: string): void;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  interactive?: boolean;
  keepInputOpen?: boolean;
  onChunk?(chunk: string, input: CommandInput): void | Promise<void>;
  onLine?(line: string, input: CommandInput): void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type CommandRunner = (
  command: readonly [string, ...string[]],
  options?: CommandOptions,
) => Promise<RunResult>;

export interface SetupDependencies {
  arch?: string;
  fetch?: typeof globalThis.fetch;
  platform?: NodeJS.Platform;
  runCommand?: CommandRunner;
  testAgent?(
    entry: PluginInstanceConfig,
    ctx: PluginFactoryContext,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface CheckContext extends PluginFactoryContext {
  arch: string;
  buildSandboxBase?(backend: SandboxBackend): Promise<void>;
  configuredPlatforms?: readonly Readonly<PlatformInstanceConfig>[];
  entry: Readonly<PluginInstanceConfig>;
  fetch: typeof globalThis.fetch;
  ingress?: Readonly<IngressConfig>;
  platform: NodeJS.Platform;
  runCommand: CommandRunner;
  runtimeDir: string;
  /** Startup checks can leave network probes to the adapter's start method. */
  startup?: boolean;
  /** The workspace time zone, for times the check shows. */
  timezone?: string;
}

export interface CheckItem {
  capabilities?: readonly string[];
  detail: string;
  /**
   * The error behind a failure. The gateway records it in full, with its
   * cause chain and stack and with secrets removed, for logs and the owner.
   */
  error?: unknown;
  fix?: { command?: string[]; hint?: string; sudo?: boolean };
  id: string;
  localized?: { 'zh-TW'?: { detail?: string; hint?: string; title: string } };
  login?: 'signed-in' | 'required';
  /**
   * The last lines a failed command printed. Doctor shows them after the
   * hint, with secrets removed; chat messages leave them out.
   */
  output?: string;
  /** A failure hides the plugin's tools and task services until a recheck passes. */
  startup?: true;
  status: 'ok' | 'warn' | 'fail' | 'info';
  title: string;
}

export interface SetupPatch {
  entry?: Partial<PluginInstanceConfig> & Record<string, unknown>;
  ingress?: Partial<IngressConfig>;
  ownerId?: string;
}

export interface PromptChoice {
  label: string;
  localized?: { 'zh-TW'?: string };
  value: string;
}

export interface SetupPrompt {
  choices?: readonly PromptChoice[];
  secret?: boolean;
  text: string;
}

export const yesNoChoices: readonly PromptChoice[] = [
  { value: 'yes', label: 'Yes', localized: { 'zh-TW': '是' } },
  { value: 'no', label: 'No', localized: { 'zh-TW': '否' } },
];

export interface StagedLogin {
  /** Publish the candidate and return an action that restores the previous login. */
  activate?(authorize: () => Promise<void>): Promise<() => Promise<void>>;
  /** Release resources. When saved is true, the previous login is no longer needed for rollback. */
  dispose?(saved: boolean, runCommand: CommandRunner): Promise<void>;
  /** Candidate-only instance options used for the test turn and final checks. */
  entry?: Partial<PluginInstanceConfig>;
}

export interface StagedInstall {
  dispose(): Promise<void>;
  entry: Partial<AgentInstanceConfig>;
  publish(authorize: () => Promise<void>): Promise<void>;
}

export interface SetupContext extends CheckContext {
  /** An operator runs this setup. The gateway stages changes until every check passes. */
  delegated?: boolean;
  install(): Promise<void>;
  locale?: 'en' | 'zh-TW';
  prompt(
    options: SetupPrompt & {
      /** Override the plan's question count for a conditional path. */
      questions?: { maximum?: boolean; total: number };
    },
  ): Promise<string>;
  /** Report a credential saved by an external login command. Pass its name only. */
  recordCredential(name: string): void;
  runCheck(id: string): Promise<CheckItem>;
  /**
   * Show a status line. Pass a value the user must copy (device codes) as `code`
   * to append it as inline code; use setupCode() to mark values inside `text`.
   */
  show(text: string, options?: { code?: string }): Promise<void>;
  signal: AbortSignal;
  stageLogin(login: StagedLogin): void;
  testTurn(): Promise<void>;
  writeConfig(patch: SetupPatch): void;
  writeCredential(key: string, value: string): void;
}

interface SetupText {
  localized?: { 'zh-TW'?: string };
  text: string;
}

export interface SetupStep {
  /** Questions in plan order. An empty list declares an automatic step. */
  asks?: readonly (SetupText & { secret?: boolean })[];
  id: string;
  localized?: { 'zh-TW'?: string };
  retryFrom?: string;
  run(ctx: SetupContext): void | Promise<void>;
  runOnLogin?: boolean;
  saves?: SetupText;
  /** The step only sets the instance owner. Delegated setup skips it. */
  setsOwner?: true;
  /** The step keeps credentials private and defers all live changes to setup. */
  supportsDelegatedLogin?: true;
  title: string;
}

export interface SetupCompletion extends Pick<
  SetupStep,
  'asks' | 'localized' | 'title'
> {
  /** Runs after the workspace configuration is saved and returns a setup summary. */
  run(
    ctx: CheckContext &
      Pick<SetupContext, 'locale' | 'prompt' | 'signal'> & {
        /** The platform's adapter, when the gateway in this process started it. */
        adapter?: PlatformAdapter;
      },
  ): string | Promise<string>;
}

export class SetupError extends Error {}

const codeOpen = '\uE000';
const codeClose = '\uE001';
const markdownOpen = '\uE002';
const markdownClose = '\uE003';
const anyMark = /[\uE000-\uE003]/u;
const allMarks = /[\uE000-\uE003]/gu;
const marked = /\uE000([^\uE000-\uE003]*)\uE001/gu;
// A code value (group 1) or a Markdown part (group 2).
const markedPart =
  /\uE000([^\uE000-\uE003]*)\uE001|\uE002([^\uE000-\uE003]*)\uE003/gu;
const hasPart = new RegExp(markedPart.source, 'u');

/**
 * Mark an ID, command or value the user may copy in setup text. Chat setup
 * shows it as inline code; the terminal shows it as is.
 */
export function setupCode(value: string) {
  return codeOpen + value.replace(allMarks, '') + codeClose;
}

/**
 * Mark Markdown that an agent wrote, such as a ticket question or a job's
 * proposal, inside gateway text. Chat keeps it as Markdown and formats it
 * like an agent reply, while the gateway's own text around it stays literal;
 * the terminal shows it as is.
 */
export function markdownPart(value: string) {
  return markdownOpen + value.replace(allMarks, '') + markdownClose;
}

/** Setup text for the terminal, without code or Markdown marks. */
export function plainSetupText(text: string) {
  return text.replace(allMarks, '');
}

/**
 * Setup text for chat. Text with marks becomes Markdown: code-marked values
 * turn into inline code, Markdown parts stay as written, and every other
 * character is escaped.
 */
export function chatSetupText(text: string): {
  format?: 'markdown';
  text: string;
} {
  if (!hasPart.test(text)) return { text: plainSetupText(text) };
  const escape = (part: string) =>
    part.replace(allMarks, '').replace(/[!-/:-@[-`{-~]/gu, '\\$&');
  let output = '';
  let end = 0;
  for (const match of text.matchAll(markedPart)) {
    output += escape(text.slice(end, match.index));
    const code = match[1];
    if (code === undefined) output += match[2]!;
    else
      output +=
        code.trim() && !code.includes('`') ? `\`${code}\`` : escape(code);
    end = match.index + match[0].length;
  }
  return { format: 'markdown', text: output + escape(text.slice(end)) };
}

/**
 * A chat message whose text may carry setupCode() or markdownPart() marks,
 * ready for any platform. Plain text with marks becomes Markdown with inline
 * code and the marked Markdown parts, so adapters render it or fall back to
 * plain text. Text with explicit entities keeps its shape: each code-marked
 * value becomes a `code` entity, Markdown parts stay plain, and the other
 * entities move to the same characters once the marks are gone. Markdown
 * text without entities loses its marks.
 */
export function renderCodeMarks<
  T extends Pick<OutboundMessage, 'entities' | 'format' | 'text'>,
>(message: T): T {
  if (!anyMark.test(message.text)) return message;
  if (message.entities?.length)
    return { ...message, ...codeEntities(message.text, message.entities) };
  if (message.format === undefined)
    return { ...message, ...chatSetupText(message.text) };
  return { ...message, text: plainSetupText(message.text) };
}

/**
 * Remove the marks from text that has explicit entities: marked values become
 * `code` entities and the other entities keep covering the same characters. A
 * marked value that overlaps another entity stays plain, because platforms
 * such as Telegram take explicit entities only when they do not overlap.
 */
function codeEntities(source: string, original: readonly TextEntity[]) {
  // shift[i] is the number of marks before source index i.
  const shift: number[] = [];
  let marks = 0;
  for (let index = 0; index <= source.length; index++) {
    shift.push(marks);
    if (anyMark.test(source[index] ?? '')) marks++;
  }
  const at = (index: number) => index - shift[index]!;
  const entities: TextEntity[] = [];
  for (const entity of original) {
    const offset = at(entity.offset);
    const length = at(entity.offset + entity.length) - offset;
    if (length > 0) entities.push({ ...entity, offset, length });
  }
  const moved = [...entities];
  for (const match of source.matchAll(marked)) {
    if (!match[1]!.trim()) continue;
    const offset = at(match.index + 1);
    const length = match[1]!.length;
    if (
      moved.some(
        (entity) =>
          offset < entity.offset + entity.length &&
          entity.offset < offset + length,
      )
    )
      continue;
    entities.push({ type: 'code', offset, length });
  }
  return {
    text: source.replace(allMarks, ''),
    entities: entities.sort((a, b) => a.offset - b.offset),
  };
}

export function agentHome(workspace: string, id: string, override?: string) {
  const home = resolve(workspace, override ?? join('agents', id, 'home'));
  if (!pathWithin(workspace, home) && !isAbsolute(override ?? ''))
    throw new SetupError(
      'A credential home outside the workspace must be absolute',
    );
  return home;
}

// Names and whole IDs share one character set, which excludes `:`.
const instanceIdPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * An agent ID or a platform instance name: letters, digits, `_`, `.`, and
 * `-`, not starting with `.` or `-`.
 */
export function isInstanceId(id: string) {
  return instanceIdPattern.test(id);
}

/**
 * A platform instance ID: the full platform kind, a hyphen, and a name, such
 * as `telegram-main` or `line-5d1dc2`. Without a name, setup generates a
 * random six-digit hex name.
 */
export function platformInstanceId(kind: string, name: string) {
  return `${kind}-${name}`;
}

export function isPlatformInstanceId(kind: string, id: string) {
  return (
    id.startsWith(kind + '-') &&
    isInstanceId(id) &&
    isInstanceId(id.slice(kind.length + 1))
  );
}

/**
 * Every platform instance keeps its files in `data/adapters/<id>/`: `home/`
 * for private credentials, `media/` for hosted media, and `state/` for adapter
 * state. Sandboxes deny the whole directory.
 */
export function adaptersDirectory(workspace: string) {
  return resolve(workspace, 'data', 'adapters');
}

export function adapterDirectory(
  workspace: string,
  id: string,
  area?: 'home' | 'media' | 'state',
) {
  if (!isInstanceId(id)) throw new SetupError('Invalid platform instance ID');
  const directory = join(adaptersDirectory(workspace), id);
  return area ? join(directory, area) : directory;
}

export function platformHome(workspace: string, id: string) {
  return adapterDirectory(workspace, id, 'home');
}

export function credentialKey(prefix: string, id: string) {
  return prefix + '_' + Buffer.from(id).toString('hex').toUpperCase();
}
