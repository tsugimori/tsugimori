/** The phone layout of the console pages. */
export const phoneQuery = '(max-width: 720px)';

/** Whether a media query matches, such as the phone layout; false before mount. */
export function useMedia(query: string) {
  const matches = ref(false);
  let list: MediaQueryList | undefined;
  const update = () => (matches.value = list?.matches ?? false);
  onMounted(() => {
    list = matchMedia(query);
    update();
    list.addEventListener('change', update);
  });
  onBeforeUnmount(() => list?.removeEventListener('change', update));
  return matches;
}
