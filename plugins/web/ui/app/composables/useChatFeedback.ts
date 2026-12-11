import type { InjectionKey, Ref } from 'vue';

import { ApiError, postJson } from '../lib/api.ts';

export interface ChatToast {
  id: number;
  ok: boolean;
  sub?: string;
  title: string;
}

export interface ChatConfirm {
  body: readonly { muted?: boolean; text: string }[];
  cancel: string;
  ok: string;
  /** Whether the confirm button is a plain primary one, not a red one. */
  primary?: boolean;
  run(): void;
  title: string;
}

/** A failed chat write, with what the inline error shows. */
export interface ChatWriteFailure {
  code: string;
  detail?: string;
  /** The longer explanation, when the catalog has one. */
  explain?: string;
  /** The localized reason, such as “The schedule has already ended”. */
  reason: string;
}

interface ChatFeedback {
  ask(confirm: ChatConfirm): void;
  close(): void;
  confirm: Ref<ChatConfirm | undefined>;
  dismiss(id: number): void;
  toast(ok: boolean, title: string, sub?: string): void;
  toasts: Ref<ChatToast[]>;
  /**
   * POSTs a chat write; on success reloads the page data and returns the
   * answer, on failure returns the localized failure.
   */
  write<T>(
    path: string,
    body: unknown,
  ): Promise<{ data: T; ok: true } | { failure: ChatWriteFailure; ok: false }>;
}

const key: InjectionKey<ChatFeedback> = Symbol('chat-feedback');

/** Toasts and the confirm dialog of the chat page, shared by its parts. */
export function provideChatFeedback(reload: () => Promise<unknown>) {
  const { m } = useConsole();
  const toasts = ref<ChatToast[]>([]);
  const confirm = ref<ChatConfirm>();
  let next = 0;
  const dismiss = (id: number) => {
    toasts.value = toasts.value.filter((toast) => toast.id !== id);
  };
  const feedback: ChatFeedback = {
    toasts,
    confirm,
    dismiss,
    toast(ok, title, sub) {
      const id = ++next;
      toasts.value = [{ id, ok, title, sub }];
      setTimeout(() => dismiss(id), ok ? 6000 : 12_000);
    },
    ask(value) {
      confirm.value = value;
    },
    close() {
      confirm.value = undefined;
    },
    async write<T>(path: string, body: unknown) {
      try {
        const data = await postJson<T>(path, body);
        await reload();
        return { ok: true as const, data };
      } catch (error) {
        const code = error instanceof ApiError ? error.key : 'internal';
        const w = m.value.chat.write;
        const reason =
          w.errors[code] ??
          m.value.error.keys[code] ??
          m.value.error.keys.internal!;
        if (!(error instanceof ApiError) || error.status !== 0) await reload();
        return {
          ok: false as const,
          failure: {
            code,
            reason,
            explain: w.errorsDetail[code],
            detail: error instanceof ApiError ? error.detail : undefined,
          },
        };
      }
    },
  };
  provide(key, feedback);
  return feedback;
}

export function useChatFeedback() {
  const feedback = inject(key);
  if (!feedback) throw new Error('The chat page provides its feedback');
  return feedback;
}
