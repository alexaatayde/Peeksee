/** Stable colour pick for a patient avatar from their UUID (ids are strings,
 *  so the old `id % n` no longer applies). */
export function tintFor<T>(palette: readonly T[], key: string): T {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}
