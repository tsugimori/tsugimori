import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
// Unquoted values cannot start with YAML collection or block scalar markers.
const skillFieldPattern =
  /^([\w.-]+)[ \t]*:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s"'[\]{}>|].*?))[ \t]*$/u;

const toolNamePattern = /^[A-Za-z0-9_][\w.-]*$/u;

/**
 * Validates SKILL.md frontmatter for a folder name. Returns the description
 * and the tools the skill declares in an optional comma-separated `tools`
 * line, such as `tools: web.fetch, WebSearch`.
 */
export function skillFrontmatter(text: string, name: string) {
  if (!skillNamePattern.test(name)) return;
  const frontmatter =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?$/mu.exec(text);
  if (frontmatter?.index !== 0) return;

  const fields: { description?: string; name?: string; tools?: string } = {};
  for (const line of frontmatter[1]!.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const field = skillFieldPattern.exec(line);
    if (!field) return;
    const [, key, doubleQuoted, singleQuoted, unquoted] = field;
    if (key !== 'name' && key !== 'description' && key !== 'tools') continue;
    if (fields[key] !== undefined) return;
    fields[key] = doubleQuoted ?? singleQuoted ?? unquoted;
  }

  const { name: declared, description } = fields;
  const tools =
    fields.tools === undefined
      ? []
      : fields.tools.split(',').map((tool) => tool.trim());
  if (
    declared !== name ||
    !description ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(description) ||
    !description.trim() ||
    !tools.every((tool) => toolNamePattern.test(tool))
  )
    return;
  return { description: description.trim(), tools: [...new Set(tools)] };
}

interface Skill {
  description: string;
  name: string;
  tools: readonly string[];
  version: string;
}

type CachedSkill = { skill?: Skill; version: string };
type Directory = {
  files: Map<string, CachedSkill | undefined>;
  version: string;
};

function unavailable(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(
      String(error.code),
    )
  );
}

export class SkillCatalog {
  readonly #directories = new Map<string, Directory>();
  readonly #warn: (path: string, reason: string) => void;

  constructor(warn: (path: string, reason: string) => void) {
    this.#warn = warn;
  }

  async #directory(root: string): Promise<Directory | undefined> {
    try {
      const stat = await lstat(root, { bigint: true });
      if (stat.isDirectory() && (await realpath(root)) === root) {
        const version = `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;
        const cached = this.#directories.get(root);
        if (cached?.version === version) return cached;
        const entries = await readdir(root, { withFileTypes: true });
        const files = new Map<string, CachedSkill | undefined>();
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.'))
            files.set(entry.name, cached?.files.get(entry.name));
        }
        const directory = { version, files };
        this.#directories.set(root, directory);
        return directory;
      }
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    this.#directories.delete(root);
  }

  async #read(path: string, name: string, cached?: CachedSkill) {
    try {
      const stat = await lstat(path, { bigint: true });
      if (!stat.isFile() || (await realpath(path)) !== path)
        return { version: 'unavailable' };
      const version = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
      if (cached?.version === version) return cached;
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = await file.stat({ bigint: true });
        if (
          !opened.isFile() ||
          stat.dev !== opened.dev ||
          stat.ino !== opened.ino ||
          (await realpath(path)) !== path
        )
          return { version: 'unavailable' };
        const content = await file.readFile();
        const parsed = skillFrontmatter(content.toString('utf8'), name);
        const skill = parsed && {
          name,
          description: Array.from(parsed.description).slice(0, 200).join(''),
          tools: parsed.tools,
          version: createHash('sha256').update(content).digest('hex'),
        };
        return { version, skill };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!unavailable(error)) throw error;
      return { version: 'unavailable' };
    }
  }

  async #skill(
    root: string,
    displayRoot: string,
    directory: Directory,
    name: string,
  ) {
    if (!directory.files.has(name)) return;
    const cached = directory.files.get(name);
    const path = join(root, name, 'SKILL.md');
    const current = await this.#read(path, name, cached);
    if (!current.skill && current.version !== cached?.version)
      this.#warn(
        `${displayRoot}/${name}/SKILL.md`,
        current.version === 'unavailable'
          ? 'Missing or unreadable SKILL.md'
          : 'Invalid skill frontmatter',
      );
    directory.files.set(name, current);
    return current.skill;
  }

  async get(workspace: string, displayRoot: string, name: string) {
    const root = join(workspace, displayRoot);
    const directory = await this.#directory(root);
    if (directory) return this.#skill(root, displayRoot, directory, name);
  }

  async list(workspace: string, displayRoot: string) {
    const root = join(workspace, displayRoot);
    const directory = await this.#directory(root);
    if (!directory) return [];
    const skills: Skill[] = [];
    // Refresh known files even when the root directory hasn't changed.
    // In-place edits change file metadata but leave the directory mtime alone.
    for (const name of directory.files.keys()) {
      const skill = await this.#skill(root, displayRoot, directory, name);
      if (skill) skills.push(skill);
    }
    return skills;
  }
}
