const records = new Map();
export function resetFiles() { records.clear(); }
export const KeplerFileSystem = {
  exists: async path => records.has(path),
  readFileAsString: async path => records.get(path),
  writeStringToFile: async (path, text) => {records.set(path, text);},
  removeFile: async path => {records.delete(path);},
};
