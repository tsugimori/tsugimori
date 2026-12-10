import type { AdminConversation, AdminWorkspace } from '@tsugimori/plugin-sdk';

import { webMessages } from './messages.ts';

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** The plain text history of a chat page, such as `/chats/a/b?view=history`. */
export function historyHref(path: string, before?: number) {
  const query = new URLSearchParams({ view: 'history' });
  if (before !== undefined) query.set('before', String(before));
  return path + '?' + query + '#newest';
}

/**
 * A chat's messages as a server-rendered page without scripts other than the
 * theme, so the history stays readable and searchable with the browser's find.
 */
export function chatHistory(
  index: string,
  path: string,
  data: AdminConversation,
  { locale, timezone }: AdminWorkspace,
) {
  const m = webMessages[locale];
  const title = escapeHtml(data.chat.title || data.chat.chatId);
  const head = (
    index.match(
      /<link\b[^>]*\brel="stylesheet"[^>]*>|<script src="\/theme\.js"><\/script>/g,
    ) ?? []
  ).join('');
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    dateStyle: 'short',
    timeStyle: 'short',
  });
  const messages = [...data.messages]
    .sort((a, b) => a.seq - b.seq)
    .map((message) => {
      const out = message.direction === 'outbound';
      const sender = out
        ? (data.chat.route.agentId ?? m.bot)
        : message.displayName || message.userId || '—';
      const text = message.deleted ? m.deleted : message.text || m.attachment;
      const stamp =
        message.recordedAt === null ? '' : time.format(message.recordedAt);
      return `<li id="m-${message.seq}" class="message"><span class="avatar${out ? ' bot' : ''}">${escapeHtml([...sender][0] ?? '—')}</span><div><div><b>${escapeHtml(sender)}</b> <span class="muted small">${escapeHtml(stamp)}</span></div><div class="history-text">${escapeHtml(text)}</div></div></li>`;
    })
    .join('');
  const older =
    data.older === undefined
      ? `<span class="muted">${m.oldest}</span>`
      : `<a href="${escapeHtml(historyHref(path, data.older))}">${m.older}</a>`;
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · ${m.history} · tsugimori</title>${head}</head>
<body><main class="page"><section class="card"><div class="card-head"><h1 class="grow">${title}</h1>
<a href="${escapeHtml(path)}">${m.backToChat}</a> <a href="${escapeHtml(historyHref(path))}">${m.newest}</a></div>
<p class="card-body small">${older}</p><ol class="history">${messages}</ol><span id="newest"></span></section></main></body></html>`;
}
