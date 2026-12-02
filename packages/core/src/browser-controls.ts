import type { ElementHandle, Page } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';

import { untilAborted } from './abort.ts';
import { renderWebText } from './web-fetch.ts';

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
const nameFromContentRoles = new Set([
  'button',
  'checkbox',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'switch',
  'tab',
  'treeitem',
]);
const controlLimit = 60;
const refsByPage = new WeakMap<Page, Map<string, ElementHandle<Element>>>();
let nextRef = 0;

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

export function inspectBrowserControl(
  element: Element,
  {
    enter,
    nameFromContent,
    nameTarget,
    origin,
    read,
    selection,
  }: {
    enter?: boolean;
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
  return {
    checked,
    credential,
    name: nameFromContent
      ? ((element as HTMLElement).innerText ?? element.textContent ?? '')
          .trim()
          .replace(/\s+/gu, ' ')
      : undefined,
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

export async function readBrowserControls(
  page: Page,
  origin: string,
  signal: AbortSignal,
  redact: (text: string) => string,
) {
  if (URL.parse(page.url())?.origin !== origin) return [];
  const snapshot = (await page.ariaSnapshotJSON({
    mode: 'ai',
    signal,
  })) as AriaNode[];
  const refs = new Map<string, ElementHandle<Element>>();
  const controls = [];
  const wrap = (value: string, limit = Infinity) =>
    renderWebText(redact(value), limit);
  try {
    for (const node of candidates(snapshot)) {
      signal.throwIfAborted();
      const locator = page.getByRef(node.ref);
      const handle = await locator
        .elementHandle({ signal, timeout: 250 })
        .catch(() => undefined);
      if (!handle) continue;
      let retained = false;
      try {
        // AI snapshots elide names that repeat descendant content. Read the
        // text from the handle so the page snapshot's refs stay valid.
        const info = await untilAborted(signal, () =>
          handle.evaluate(inspectBrowserControl, {
            nameFromContent:
              node.name === undefined && nameFromContentRoles.has(node.role),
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
          continue;
        const name = node.name ?? info.name ?? '';
        signal.throwIfAborted();
        const ref = `c${(++nextRef).toString(36)}`;
        refs.set(ref, handle);
        retained = true;
        controls.push({
          order: info.order,
          data: {
            ref,
            role: node.role,
            name: wrap(name.trim(), 120),
            ...(info.value !== undefined && { value: wrap(info.value) }),
            ...(info.checked !== undefined && { checked: info.checked }),
            ...(info.options && {
              options: info.options.map(({ label, value }) => ({
                label: wrap(label),
                value: wrap(value),
              })),
            }),
          },
        });
        if (controls.length === controlLimit) break;
      } finally {
        if (!retained) void handle.dispose().catch(() => {});
      }
    }
    signal.throwIfAborted();
    if (URL.parse(page.url())?.origin !== origin) {
      for (const handle of refs.values()) void handle.dispose().catch(() => {});
      return [];
    }
    refsByPage.set(page, refs);
    return controls
      .sort(({ order: left }, { order: right }) => {
        for (
          let index = 0;
          index < Math.min(left.length, right.length);
          index++
        )
          if (left[index] !== right[index]) return left[index]! - right[index]!;
        return left.length - right.length;
      })
      .map(({ data }) => data);
  } catch (error) {
    for (const handle of refs.values()) void handle.dispose().catch(() => {});
    throw error;
  }
}
