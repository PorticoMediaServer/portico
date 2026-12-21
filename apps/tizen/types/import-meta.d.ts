// Vite's build-time module pattern (`import.meta.glob`), as `src/avplay.ts` uses it.
interface ImportMeta {
  glob<T>(pattern: string): Record<string, () => Promise<T>>;
}
