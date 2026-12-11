import { ApiError, getJson } from '../lib/api.ts';

/**
 * Loads a console API path on mount, when the path changes, and after live
 * events that change page data (debounced). Keeps the last data on a failed reload, with the time
 * it was loaded, so a page can show stale data with a notice.
 */
export function useApi<T>(path: () => string | undefined) {
  const data = shallowRef<T>();
  const error = shallowRef<ApiError>();
  const pending = ref(true);
  const loadedAt = ref<number>();
  const { dataEvents } = useConsole();
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function refresh() {
    request?.abort();
    const resource = path();
    if (resource === undefined) {
      pending.value = false;
      return;
    }
    const controller = new AbortController();
    request = controller;
    pending.value = true;
    try {
      const result = await getJson<T>(resource, controller.signal);
      if (controller.signal.aborted) return;
      data.value = result;
      error.value = undefined;
      loadedAt.value = Date.now();
    } catch (cause) {
      if (controller.signal.aborted) return;
      error.value =
        cause instanceof ApiError
          ? cause
          : new ApiError(resource, 0, 'internal');
    } finally {
      if (!controller.signal.aborted) pending.value = false;
    }
  }

  onMounted(() => void refresh());
  watch(path, () => {
    data.value = undefined;
    void refresh();
  });
  watch(dataEvents, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), 500);
  });
  onBeforeUnmount(() => {
    request?.abort();
    clearTimeout(timer);
  });
  return { data, error, loadedAt, pending, refresh };
}
