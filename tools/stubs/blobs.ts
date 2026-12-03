/** بديل في الذاكرة عن Netlify Blobs — للفحوص المحلية فقط. */
const stores = new Map<string, Map<string, unknown>>();

export function getStore(name: string) {
  const store = stores.get(name) ?? new Map<string, unknown>();
  stores.set(name, store);
  return {
    async set(key: string, value: unknown) {
      store.set(key, value);
    },
    async get(key: string, _options?: { type?: string }) {
      return store.get(key) ?? null;
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}
