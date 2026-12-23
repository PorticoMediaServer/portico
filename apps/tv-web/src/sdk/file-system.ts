import {platformStorage} from '../platform/active';

/**
 * `@amazon-devices/kepler-file-system`, for the Fire TV bridge's record store
 * (`apps/vega/src/bridge/storage.ts`, which keeps every record in two checksummed slots and reads
 * each write back). A file is one entry in the platform adapter's storage: the app's own
 * `localStorage` on a TV, which the TV keeps per app and removes with it.
 */
const PREFIX = 'portico.file:';

function stored(path: string): string | null {
  return platformStorage().getItem(PREFIX + path);
}

export const KeplerFileSystem = {
  exists: async (path: string): Promise<boolean> => stored(path) !== null,
  readFileAsString: async (path: string, _encoding?: string): Promise<string> => {
    const text = stored(path);
    if (text === null) throw new Error('No such file.');
    return text;
  },
  writeStringToFile: async (path: string, text: string, _encoding?: string): Promise<void> => {
    platformStorage().setItem(PREFIX + path, text);
  },
  removeFile: async (path: string): Promise<void> => {
    platformStorage().removeItem(PREFIX + path);
  },
};
