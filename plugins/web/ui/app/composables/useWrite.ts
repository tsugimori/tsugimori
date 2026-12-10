import { ApiError, postJson } from '../lib/api.ts';

/**
 * One owner write: disabled while it is sending, the error kept for display
 * (the caller keeps the input), and `sent` once it went through.
 */
export function useWrite(onSent?: () => void) {
  const sending = ref(false);
  const sent = ref(false);
  const failure = ref<string>();
  const { m } = useConsole();

  async function send(path: string, body: unknown) {
    if (sending.value) return false;
    sending.value = true;
    failure.value = undefined;
    try {
      await postJson(path, body);
      sent.value = true;
      onSent?.();
      return true;
    } catch (error) {
      const key = error instanceof ApiError ? error.key : 'internal';
      const text = m.value.error.keys[key] ?? m.value.error.keys.internal!;
      const detail =
        error instanceof ApiError && error.detail
          ? `${text} (${error.detail})`
          : text;
      failure.value = m.value.error.write(detail);
      return false;
    } finally {
      sending.value = false;
    }
  }

  return { failure, send, sending, sent };
}
