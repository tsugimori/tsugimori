import type { ContextAssembler } from '@tsugimori/context';
import type { ChatRef, ToolResult } from '@tsugimori/plugin-sdk';

import { splitToolResult, toolResultWithImages } from '@tsugimori/plugin-sdk';
import { realpath } from 'node:fs/promises';

import { describeError } from './errors.ts';
import { type GuideReader, readGuide } from './guides.ts';

export type AttachedSkill = { content: string; path: string };

export type SkillReader = GuideReader & {
  context: Pick<ContextAssembler, 'skillDirectory' | 'skillTools'>;
};

const skillPathPattern = /\/([^/]+)\/SKILL\.md$/u;

/**
 * Attaches a skill to the result of the first call in a turn of a tool the
 * skill declares in its frontmatter `tools` line, unless the turn already read
 * that skill with guide.read or got it attached to another tool's result.
 * Skills resolve as in guide.read: a chat skill replaces a workspace skill of
 * the same name.
 */
export class SkillAttachments {
  readonly #reader: SkillReader;
  readonly #chat: ChatRef;
  readonly #taskId: string;
  /** Skills this turn already read or got attached. */
  readonly #covered = new Set<string>();
  /** Tools this turn already called successfully. */
  readonly #used = new Set<string>();
  #declared?: Promise<ReadonlyMap<string, readonly string[]>>;

  constructor(reader: SkillReader, chat: ChatRef, taskId: string) {
    this.#reader = reader;
    this.#chat = chat;
    this.#taskId = taskId;
  }

  async #load() {
    const declared = new Map<string, string[]>();
    try {
      const workspace = await realpath(this.#reader.workspace);
      for (const { name, tools } of await this.#reader.context.skillTools(
        workspace,
        this.#chat,
      ))
        for (const tool of tools)
          declared.set(tool, [...(declared.get(tool) ?? []), name]);
    } catch (error) {
      this.#reader.log({
        level: 'error',
        event: 'skills.tools_failed',
        taskId: this.#taskId,
        error: describeError(error),
      });
    }
    return declared;
  }

  /** Notes a successful guide.read of a SKILL.md so it is not attached again. */
  observe(tool: string, args: unknown, result: unknown) {
    if (tool !== 'guide.read' || !result || typeof result !== 'object') return;
    if (!('content' in result)) return;
    const path = (args as { path?: unknown } | undefined)?.path;
    const name =
      typeof path === 'string' ? skillPathPattern.exec(path)?.[1] : undefined;
    if (name) this.#covered.add(name);
  }

  /**
   * The skills a successful call of `tool` brings: its declared skills not yet
   * covered in this turn when this is the tool's first successful call.
   */
  async take(tool: string): Promise<AttachedSkill[]> {
    if (this.#used.has(tool)) return [];
    this.#used.add(tool);
    const declared = await (this.#declared ??= this.#load());
    const names = (declared.get(tool) ?? []).filter(
      (name) => !this.#covered.has(name),
    );
    for (const name of names) this.#covered.add(name);
    const skills: AttachedSkill[] = [];
    for (const result of await Promise.all(
      names.map((name) =>
        readGuide(
          this.#reader,
          `skills/${name}/SKILL.md`,
          this.#chat,
          this.#taskId,
        ),
      ),
    ))
      if ('content' in result) skills.push(result);
    if (skills.length)
      this.#reader.log({
        level: 'info',
        event: 'skills.attached',
        taskId: this.#taskId,
        target: skills.map(({ path }) => path).join(', '),
        reason: tool,
      });
    return skills;
  }

  /** The text shown with an agent's built-in tool result, if any. */
  async text(tool: string) {
    const skills = await this.take(tool);
    if (skills.length)
      return skills
        .map(
          ({ content, path }) =>
            `Skill ${path} covers ${tool}. Follow it:\n\n${content}`,
        )
        .join('\n\n');
  }
}

/** A gateway tool result with attached skills, keeping its images. */
export function withSkills(
  value: ToolResult,
  skills: readonly AttachedSkill[],
): ToolResult {
  if (!skills.length) return value;
  const { result, images } = splitToolResult(value);
  const attached = { result, skills };
  return images.length ? toolResultWithImages(attached, images) : attached;
}
