/** Share pending checks, bound memory, and retry transient failures on the next mount. */
export function createPathCache(check: (path: string) => Promise<boolean>, now = Date.now) {
  const entries = new Map<string, { promise: Promise<boolean>; expires: number }>();
  return {
    check(path: string): Promise<boolean> {
      const cached = entries.get(path);
      if (cached && cached.expires > now()) return cached.promise;
      const entry = { promise: Promise.resolve(false), expires: Infinity };
      entry.promise = Promise.resolve().then(() => check(path)).then(value => {
        entry.expires = now() + (value ? 30_000 : 3_000);
        return value;
      }, error => { if (entries.get(path) === entry) entries.delete(path); throw error; });
      entries.set(path, entry);
      if (entries.size > 1000) entries.delete(entries.keys().next().value!);
      return entry.promise;
    },
    clear() { entries.clear(); },
  };
}
