import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

/**
 * A small DOM for page scripts that the tests run without Chromium. It
 * supports the selectors the post readers use: tags, `[attr]`, `[attr="v"]`,
 * `[attr*="v"]`, `[attr^="v"]` and `[attr$="v"]`, the descendant
 * combinator, and comma lists. Any other selector throws.
 */
export class FakeElement {
  readonly attributes: Record<string, string>;
  readonly children: FakeElement[] = [];
  readonly ownText: string;
  readonly tagName: string;
  onClick?: () => void;
  parent?: FakeElement;
  #base: string;

  constructor(
    tag: string,
    attributes: Record<string, string> = {},
    children: (FakeElement | string)[] = [],
    base = 'https://x.com/',
  ) {
    this.tagName = tag.toUpperCase();
    this.attributes = attributes;
    this.#base = base;
    let text = '';
    for (const child of children) {
      if (typeof child === 'string') text += child;
      else this.append(child);
    }
    this.ownText = text;
  }

  append(child: FakeElement) {
    child.parent = this;
    this.children.push(child);
  }

  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }

  get innerText(): string {
    return [this.ownText, ...this.children.map((child) => child.innerText)]
      .filter(Boolean)
      .join(' ');
  }

  get textContent() {
    return this.innerText;
  }

  get parentElement(): FakeElement | null {
    return this.parent ?? null;
  }

  get href() {
    const value = this.attributes.href;
    return value === undefined ? '' : new URL(value, this.#base).href;
  }

  get src() {
    return this.attributes.src ?? '';
  }

  get currentSrc() {
    return this.src;
  }

  get poster() {
    return this.attributes.poster ?? '';
  }

  get type() {
    return this.attributes.type ?? '';
  }

  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }

  hasAttribute(name: string) {
    return name in this.attributes;
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  getClientRects() {
    return this.attributes.hidden === undefined ? [{}] : [];
  }

  click() {
    clicked.push(this.innerText);
    this.onClick?.();
  }

  contains(other: FakeElement): boolean {
    return (
      other === this ||
      (other.parent !== undefined && this.contains(other.parent))
    );
  }

  matches(selector: string) {
    return selectors(selector).some((chain) => matchesChain(this, chain));
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    return this.parent?.closest(selector) ?? null;
  }

  querySelectorAll(selector: string) {
    const found: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (
          selectors(selector).some((chain) => matchesChain(child, chain, this))
        )
          found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** The text of every element clicked since the last reset. */
export const clicked: string[] = [];

type Operator = '=' | '*=' | '^=' | '$=';

interface Simple {
  attributes: { name: string; op?: Operator; value?: string }[];
  tag?: string;
}

function selectors(selector: string): Simple[][] {
  return selector.split(',').map((part) =>
    part
      .trim()
      .split(/\s+(?![^[]*\])/u)
      .map((compound) => {
        const tag = /^[a-z]+/iu.exec(compound)?.[0];
        const pattern = /\[([\w-]+)(?:([*^$]?=)"([^"]*)")?\]/gu;
        if (compound.replace(pattern, '') !== (tag ?? ''))
          throw new Error(`Unsupported selector: ${compound}`);
        const attributes = [...compound.matchAll(pattern)].map(
          ([, name = '', op, value]) => ({
            name,
            ...(op && { op: op as Operator, value }),
          }),
        );
        return { attributes, ...(tag && { tag: tag.toUpperCase() }) };
      }),
  );
}

function matchesSimple(element: FakeElement, simple: Simple) {
  if (simple.tag && element.tagName !== simple.tag) return false;
  return simple.attributes.every(({ name, op, value = '' }) => {
    const actual = element.attributes[name];
    if (actual === undefined) return false;
    if (op === '=') return actual === value;
    if (op === '*=') return actual.includes(value);
    if (op === '^=') return actual.startsWith(value);
    if (op === '$=') return actual.endsWith(value);
    return true;
  });
}

function matchesChain(
  element: FakeElement,
  chain: Simple[],
  scope?: FakeElement,
): boolean {
  const last = chain.at(-1);
  if (!last || !matchesSimple(element, last)) return false;
  let rest = chain.slice(0, -1);
  for (
    let node = element.parent;
    node && rest.length && node !== scope;
    node = node.parent
  )
    if (matchesSimple(node, rest.at(-1)!)) rest = rest.slice(0, -1);
  return rest.length === 0;
}

/** An element parsed from saved markup, whose text keeps document order. */
class ParsedElement extends FakeElement {
  readonly content: (FakeElement | string)[] = [];

  override get innerText(): string {
    if (this.tagName === 'BR') return '\n';
    return this.content
      .map((node) => (typeof node === 'string' ? node : node.innerText))
      .join('');
  }
}

const voidElements = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

function decodeEntities(text: string) {
  return text.replace(
    /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos|nbsp));/giu,
    (_, decimal?: string, hex?: string, name?: string) =>
      decimal
        ? String.fromCodePoint(Number(decimal))
        : hex
          ? String.fromCodePoint(Number.parseInt(hex, 16))
          : ({
              amp: '&',
              apos: "'",
              gt: '>',
              lt: '<',
              nbsp: '\u00a0',
              quot: '"',
            }[name!.toLowerCase()] ?? ''),
  );
}

/**
 * Parse markup that Chromium serialized, such as a saved page, into
 * FakeElements under a `body` element. It handles quoted attributes, void
 * elements, comments, and character references, which is what Chromium
 * writes; scripts and styles must be removed first.
 */
export function parseHtml(html: string, base = 'https://x.com/') {
  const body = new ParsedElement('body', {}, [], base);
  const open: ParsedElement[] = [body];
  const token =
    /<!--[\s\S]*?-->|<\/([a-z][\w-]*)\s*>|<([a-z][\w-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*"[^"]*")?)*)\s*\/?>|[^<]+/giu;
  for (const [text, close, tag, attributes = ''] of html.matchAll(token)) {
    const current = open.at(-1)!;
    if (close) {
      const index = open.findLastIndex(
        (element) => element.tagName === close.toUpperCase(),
      );
      if (index > 0) open.length = index;
    } else if (tag) {
      const values: Record<string, string> = {};
      for (const [, name = '', value] of attributes.matchAll(
        /([^\s"'>/=]+)(?:\s*=\s*"([^"]*)")?/gu,
      ))
        values[name] = decodeEntities(value ?? '');
      const element = new ParsedElement(tag, values, [], base);
      current.append(element);
      current.content.push(element);
      if (!voidElements.has(tag.toLowerCase()) && !text.endsWith('/>'))
        open.push(element);
    } else if (!text.startsWith('<!--')) {
      current.content.push(decodeEntities(text));
    }
  }
  return body;
}

export const h = (
  tag: string,
  attributes: Record<string, string> = {},
  ...children: (FakeElement | string)[]
) => new FakeElement(tag, attributes, children);

/** One loaded page: its body, and the JSON responses it fetches. */
export interface FakeDocument {
  body: FakeElement;
  /** Called on each scroll with the scroll position. */
  onScroll?(y: number): void;
  responses?: { body: string; url: string }[];
  /** Where the page ends up, such as a sign-in redirect. */
  url?: string;
}

/** A Playwright page stand-in that runs page scripts against a FakeElement tree. */
export class FakePostsPage extends EventEmitter {
  address = '';
  readonly navigations: string[] = [];
  scrollY = 0;
  current?: FakeDocument;
  readonly maxScroll: number;
  readonly #load: (url: string) => FakeDocument;

  constructor(load: (url: string) => FakeDocument, maxScroll = 1_600) {
    super();
    this.#load = load;
    this.maxScroll = maxScroll;
  }

  respond(url: string, body: string, headers: Record<string, string> = {}) {
    this.emit('response', {
      request: () => ({ headers: () => headers }),
      text: async () => body,
      url: () => url,
    });
  }

  async goto(url: string) {
    this.navigations.push(url);
    this.current = this.#load(url);
    this.address = this.current.url ?? url;
    this.scrollY = 0;
    for (const { body, url: address } of this.current.responses ?? [])
      this.respond(address, body);
    return { status: () => 200, url: () => this.address };
  }

  url() {
    return this.address;
  }

  async waitForLoadState() {}

  async evaluate(fn: unknown, arg?: unknown) {
    const document = {
      body: this.current?.body,
      querySelectorAll: (selector: string) =>
        this.current?.body.querySelectorAll(selector) ?? [],
    };
    const context = {
      arg,
      document,
      innerHeight: 800,
      scrollBy: (_x: number, y: number) => {
        this.scrollY = Math.min(this.maxScroll, this.scrollY + y);
        this.current?.onScroll?.(this.scrollY);
      },
    };
    Object.defineProperty(context, 'scrollY', { get: () => this.scrollY });
    return structuredClone(
      runInNewContext(`(${String(fn)})(arg)`, context) as unknown,
    );
  }
}
