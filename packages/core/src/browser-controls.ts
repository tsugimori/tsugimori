import type { JSONSchema } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';

import type { BrowserPoint } from './browser-input.ts';

import { untilAborted } from './abort.ts';
import { renderWebText } from './web-page-source.ts';

interface AriaNode {
  children?: AriaNode[];
  disabled?: boolean;
  name?: string;
  ref?: string;
  role: string;
}

const controlRoles = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);
const controlLimit = 60;
const controlBatchSize = 32;
const refsByPage = new WeakMap<Page, Map<string, ElementHandle<Element>>>();
let nextRef = 0;

export interface BrowserControlListing {
  find?: string;
  offset?: number;
}

export const browserControlListingProperties = {
  find: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description:
      'List controls whose name or href contains this text, ignoring case.',
  },
  offset: {
    type: 'integer',
    minimum: 0,
    description: 'Skip this many matching controls before listing up to 60.',
  },
} satisfies Record<string, JSONSchema>;

export const emptyBrowserControls = { controls: [], controlsTotal: 0 };

export function staleBrowserControl() {
  return new ToolFailure(
    'The control is no longer on the page. Read the page again.',
  );
}

export function takeBrowserControls(
  page: Page,
  ...requested: (string | undefined)[]
) {
  const refs = refsByPage.get(page);
  refsByPage.delete(page);
  for (const [ref, handle] of refs ?? [])
    if (!requested.includes(ref)) void handle.dispose().catch(() => {});
  return requested.map((ref) =>
    ref === undefined ? undefined : refs?.get(ref),
  );
}

function controlAtPoint({ x, y, roles }: BrowserPoint & { roles: string[] }) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x >= innerWidth ||
    y >= innerHeight
  )
    return 'outside';
  const parentOf = (node: Element) => {
    const tree = node.getRootNode();
    return (
      node.assignedSlot ??
      node.parentElement ??
      (tree.nodeType === 11 ? (tree as ShadowRoot).host : null)
    );
  };
  let root = document;
  let hit: Element | null;
  for (;;) {
    hit = root.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(x, y);
      if (!child || child === hit) break;
      hit = child;
    }
    if (!hit || !hit.matches('iframe, frame')) break;
    const frame = hit as HTMLIFrameElement;
    // A bounding rectangle can map coordinates only for axis-aligned frames.
    for (let node: Element | null = frame; node; node = parentOf(node)) {
      const { perspective, rotate, scale, transform } = getComputedStyle(node);
      if (
        perspective !== 'none' ||
        rotate !== 'none' ||
        scale.split(' ').some((axis) => parseFloat(axis) <= 0)
      )
        return null;
      if (transform === 'none') continue;
      const { a, b, c, d, is2D } = new DOMMatrixReadOnly(transform);
      if (!is2D || b !== 0 || c !== 0 || a <= 0 || d <= 0) return null;
    }
    const bounds = frame.getBoundingClientRect();
    const inset = getComputedStyle(frame);
    const localX =
      ((x - bounds.left) * frame.offsetWidth) / bounds.width -
      frame.clientLeft -
      parseFloat(inset.paddingLeft);
    const localY =
      ((y - bounds.top) * frame.offsetHeight) / bounds.height -
      frame.clientTop -
      parseFloat(inset.paddingTop);
    if (
      localX < 0 ||
      localY < 0 ||
      localX >=
        frame.clientWidth -
          parseFloat(inset.paddingLeft) -
          parseFloat(inset.paddingRight) ||
      localY >=
        frame.clientHeight -
          parseFloat(inset.paddingTop) -
          parseFloat(inset.paddingBottom)
    )
      break;
    const child = frame.contentDocument;
    if (!child) return null;
    root = child;
    x = localX;
    y = localY;
  }

  let clickable: Element | undefined;
  for (let node = hit; node;) {
    if (
      node.matches(
        'button, a[href], area[href], input, select, textarea, summary, [contenteditable]:not([contenteditable="false"])',
      ) ||
      node
        .getAttribute('role')
        ?.trim()
        .split(/\s+/u)
        .some((role) => roles.includes(role))
    )
      return node;
    if (node.tagName === 'LABEL' && (node as HTMLLabelElement).control)
      return (node as HTMLLabelElement).control;
    if (
      !clickable &&
      (node.matches('[tabindex]') || (node as HTMLElement).onclick)
    )
      clickable = node;
    node = parentOf(node);
  }
  return clickable ?? hit ?? root.documentElement;
}

export async function browserControlAtPoint(
  page: Page,
  point: BrowserPoint,
  signal: AbortSignal,
) {
  const hit = await untilAborted(signal, async () => {
    const handle = await page.evaluateHandle(controlAtPoint, {
      ...point,
      roles: [...controlRoles],
    });
    if (signal.aborted) {
      void handle.dispose().catch(() => {});
      signal.throwIfAborted();
    }
    return handle;
  });
  const element = hit.asElement();
  if (element) return element;
  try {
    if ((await hit.jsonValue()) === 'outside')
      throw new ToolFailure(
        'The click coordinates must be inside the viewport',
      );
    throw new ToolFailure(
      'The point is in a frame whose controls cannot be inspected',
    );
  } finally {
    void hit.dispose().catch(() => {});
  }
}

export function inspectBrowserControl(
  element: Element,
  {
    enter,
    link,
    nameFromContent,
    nameTarget,
    origin,
    read,
    selection,
  }: {
    enter?: boolean;
    link?: boolean;
    nameFromContent?: boolean;
    nameTarget?: boolean;
    origin: string;
    read?: boolean;
    selection?: string;
  },
) {
  const visible = (node: Element) => {
    const { width, height } = node.getBoundingClientRect();
    return (
      width > 0 &&
      height > 0 &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    );
  };
  if (
    !element.isConnected ||
    !visible(element) ||
    element.matches(':disabled') ||
    element.closest('[inert], [aria-disabled="true" i]')
  )
    return null;
  const view = element.ownerDocument.defaultView;
  if (!view || view.origin !== origin) return null;
  // A frame and its ancestors must be visible and accessible from the top page.
  for (let frame: Window = view; frame !== frame.top; frame = frame.parent) {
    if (!frame.frameElement || !visible(frame.frameElement)) return null;
  }

  // ARIA ownership can move a control within the accessibility tree.
  const order: number[] = [];
  if (read) {
    for (let node: Element | null = element; node;) {
      let index = 0;
      for (
        let sibling = node.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      )
        index++;
      order.unshift(index);
      const root = node.getRootNode();
      node =
        node.parentElement ??
        (root.nodeType === 11
          ? (root as ShadowRoot).host
          : (node.ownerDocument.defaultView?.frameElement ?? null));
    }
  }

  const input =
    element.tagName === 'INPUT' ? (element as HTMLInputElement) : undefined;
  const textarea =
    element.tagName === 'TEXTAREA'
      ? (element as HTMLTextAreaElement)
      : undefined;
  const select =
    element.tagName === 'SELECT' ? (element as HTMLSelectElement) : undefined;
  const text =
    textarea ||
    (input &&
    ['text', 'password', 'email', 'tel', 'search', 'url', 'number'].includes(
      input.type,
    )
      ? input
      : undefined);
  const autocomplete = text?.autocomplete.toLowerCase().split(/\s+/u) ?? [];
  const totp = autocomplete.includes('one-time-code');
  const credential =
    totp ||
    input?.type === 'password' ||
    autocomplete.includes('current-password') ||
    autocomplete.includes('new-password');

  const form = enter
    ? ((element as HTMLInputElement).form ?? element.closest('form'))
    : undefined;
  const submit =
    form &&
    [
      ...(form.getRootNode() as Document | ShadowRoot).querySelectorAll<
        HTMLInputElement | HTMLButtonElement
      >('button, input'),
    ].find(
      (candidate) =>
        candidate.form === form &&
        (candidate.type === 'submit' || candidate.type === 'image'),
    );
  const selectorFor = (target: Element) => {
    const segments: string[] = [];
    let path: string[] = [];
    for (let node: Element | null = target; node;) {
      const parent: ParentNode | null = node.parentNode;
      const siblings = parent?.children;
      const index = siblings
        ? Array.prototype.indexOf.call(siblings, node) + 1
        : 1;
      path.unshift(`:nth-child(${index})`);
      if (parent?.nodeType === 11) {
        segments.unshift(path.join(' > '));
        path = [];
        node = (parent as ShadowRoot).host;
      } else {
        node = node.parentElement;
      }
    }
    path[0] += ':root';
    segments.unshift(path.join(' > '));
    return segments.map((part) => 'css=' + part).join(' >> ');
  };
  const nameControl =
    submit &&
    !submit.matches(':disabled') &&
    (text || element.tagName === 'SELECT')
      ? submit
      : element;
  const nativeCheck = input?.type === 'checkbox' || input?.type === 'radio';
  const ariaCheck = element.getAttribute('aria-checked');
  const checked = nativeCheck
    ? input.checked
    : ariaCheck === 'true' || ariaCheck === 'false'
      ? ariaCheck === 'true'
      : undefined;
  const selected =
    select && selection !== undefined
      ? Array.from(select.options).find(
          (option) =>
            !option.matches(':disabled') &&
            (option.label === selection || option.value === selection),
        )
      : undefined;
  const rawHref =
    link || (nameTarget && !read)
      ? element.getAttribute('href')?.trim()
      : undefined;
  const url = rawHref ? URL.parse(rawHref, element.baseURI) : null;
  const href =
    url && url.protocol !== 'javascript:'
      ? url.origin === origin
        ? url.pathname + url.search
        : url.href
      : undefined;
  const documentRoot = element.tagName === 'BODY' || element.tagName === 'HTML';
  const alternateName =
    nameTarget && !documentRoot
      ? [
          ...Array.from(element.querySelectorAll('img[alt]'), (node) =>
            node.getAttribute('alt'),
          ),
          element.getAttribute('aria-label'),
          element.getAttribute('title'),
          ...Array.from(
            element.querySelectorAll('[aria-label], [title]'),
            (node) =>
              node.getAttribute('aria-label')?.trim() ||
              node.getAttribute('title'),
          ),
        ]
          .find((name) => name?.trim())
          ?.trim()
      : undefined;
  return {
    alternateName,
    checked,
    credential,
    href,
    hrefPath: href === undefined ? undefined : url?.pathname,
    name:
      nameFromContent && !documentRoot
        ? ((element as HTMLElement).innerText ?? element.textContent ?? '')
            .trim()
            .replace(/\s+/gu, ' ')
        : undefined,
    nativeLink: element.matches('a[href], area[href]'),
    options:
      read && select
        ? Array.from(select.options, (option) => ({
            label: option.label,
            value: option.value,
          }))
        : undefined,
    order,
    selection: selected && { label: selected.label, value: selected.value },
    select: Boolean(select),
    nameSelector: nameTarget ? selectorFor(element) : undefined,
    submitSelector:
      nameTarget && nameControl !== element
        ? selectorFor(nameControl)
        : undefined,
    text: Boolean(text && !text.readOnly),
    totp,
    textarea: Boolean(textarea),
    value: read
      ? (select?.value ?? (credential ? undefined : text?.value))
      : undefined,
  };
}

export async function browserControlIdentity(
  handle: ElementHandle<Element>,
  selector: string,
  signal: AbortSignal,
) {
  const frame = await handle.ownerFrame();
  if (!frame) throw staleBrowserControl();
  const snapshot = (await frame.locator(selector).ariaSnapshotJSON({
    depth: 1,
    timeout: 500,
    signal,
  })) as AriaNode[];
  return { name: snapshot[0]?.name ?? '', role: snapshot[0]?.role ?? '' };
}

function* candidates(
  nodes: readonly AriaNode[],
): Generator<AriaNode & { ref: string }> {
  for (const node of nodes) {
    if (node.ref && !node.disabled && controlRoles.has(node.role))
      yield { ...node, ref: node.ref };
    if (node.children) yield* candidates(node.children);
  }
}

async function inspectInBatches<T, U>(
  values: T[],
  inspect: (value: T) => Promise<U | undefined>,
) {
  const results: U[] = [];
  for (let start = 0; start < values.length; start += controlBatchSize) {
    const batch = await Promise.allSettled(
      values.slice(start, start + controlBatchSize).map(inspect),
    );
    for (const item of batch) {
      if (item.status === 'rejected') throw item.reason;
      if (item.value !== undefined) results.push(item.value);
    }
  }
  return results;
}

export async function readBrowserControls(
  page: Page,
  origin: string,
  signal: AbortSignal,
  redact: (text: string) => string,
  { find, offset = 0 }: BrowserControlListing = {},
) {
  if (URL.parse(page.url())?.origin !== origin) return emptyBrowserControls;
  const snapshot = (await page.ariaSnapshotJSON({
    mode: 'ai',
    signal,
  })) as AriaNode[];
  const refs = new Map<string, ElementHandle<Element>>();
  const handles = new Set<ElementHandle<Element>>();
  const search = find?.toLowerCase();
  const wrap = (value: string) => renderWebText(redact(value), Infinity);
  try {
    // Resolving an elided name with another snapshot invalidates the AI refs.
    // Resolve every candidate to a handle before inspecting names.
    const elements = await inspectInBatches(
      Array.from(candidates(snapshot)),
      async (node) => {
        signal.throwIfAborted();
        const handle = await page
          .getByRef(node.ref)
          .elementHandle({ signal, timeout: 250 })
          .catch(() => undefined);
        if (!handle) return;
        handles.add(handle);
        return { handle, node };
      },
    );
    const matches = await inspectInBatches(
      elements,
      async ({ handle, node }) => {
        signal.throwIfAborted();
        const info = await untilAborted(signal, () =>
          handle.evaluate(inspectBrowserControl, {
            link: node.role === 'link',
            nameTarget: !node.name?.trim(),
            origin,
            read: true,
          }),
        ).catch(() => null);
        if (
          !info ||
          ((node.role === 'listbox' || node.role === 'combobox') &&
            !info.select &&
            !info.text)
        )
          return;
        const accessibleName = info.nameSelector
          ? (
              await browserControlIdentity(
                handle,
                info.nameSelector,
                signal,
              ).catch(() => undefined)
            )?.name.trim()
          : node.name?.trim();
        const name = redact(
          accessibleName?.replace(/\s+/gu, ' ') ||
            info.alternateName ||
            info.hrefPath ||
            '',
        );
        const href = info.href === undefined ? undefined : redact(info.href);
        if (
          search !== undefined &&
          !name.toLowerCase().includes(search) &&
          !href?.toLowerCase().includes(search)
        )
          return;
        return { handle, href, info, name, role: node.role };
      },
    );
    signal.throwIfAborted();
    if (URL.parse(page.url())?.origin !== origin) return emptyBrowserControls;
    matches.sort(({ info: { order: left } }, { info: { order: right } }) => {
      for (let index = 0; index < Math.min(left.length, right.length); index++)
        if (left[index] !== right[index]) return left[index]! - right[index]!;
      return left.length - right.length;
    });
    const controls = matches
      .slice(offset, offset + controlLimit)
      .map(({ handle, href, info, name, role }) => {
        const ref = `c${(++nextRef).toString(36)}`;
        refs.set(ref, handle);
        return {
          ref,
          role,
          name: renderWebText(name, 120),
          ...(href !== undefined && { href }),
          ...(info.value !== undefined && { value: wrap(info.value) }),
          ...(info.checked !== undefined && { checked: info.checked }),
          ...(info.options && {
            options: info.options.map(({ label, value }) => ({
              label: wrap(label),
              value: wrap(value),
            })),
          }),
        };
      });
    refsByPage.set(page, refs);
    for (const handle of refs.values()) handles.delete(handle);
    return {
      controls,
      controlsTotal: matches.length,
      ...(offset + controls.length < matches.length && {
        controlsTruncated: true,
      }),
    };
  } finally {
    for (const handle of handles) void handle.dispose().catch(() => {});
  }
}
