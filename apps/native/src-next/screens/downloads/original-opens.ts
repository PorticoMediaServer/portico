/** Containers AVPlayer opens as a local file. */
const appleFileContainers = new Set(['mp4', 'm4v', 'mov', 'm4a', 'm4b', 'mp3', 'aac', 'flac', 'wav', 'aiff', 'caf']);
/** Containers Media3 opens as a local file. */
const androidFileContainers = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'ts', 'm2ts', 'mp3', 'm4a', 'm4b', 'aac', 'flac', 'ogg', 'opus', 'wav']);

/** Whether a title's original file, once downloaded, is one this device's native player can open.
 * A download plays from the device with nothing to convert it; the download sheet warns beside
 * Original when the container is not supported, so nobody finds out on a plane. */
const NAMES: Readonly<Record<string, string>> = {matroska: 'mkv', mpegts: 'ts', 'mpeg-ts': 'ts', quicktime: 'mov', mpeg4: 'mp4', '3gp': 'mp4', '3g2': 'mp4', mj2: 'mp4', isom: 'mp4'};

/** True or false when the container is known; undefined when the server did not say what it is. */
export function devicePlayerOpens(container: string, platform: 'apple' | 'android'): boolean | undefined {
  const names = container.toLowerCase().split(/[,\s/]+/).map(name => NAMES[name] ?? name).filter(Boolean);
  if (!names.length) return undefined;
  const supported = platform === 'apple' ? appleFileContainers : androidFileContainers;
  return names.some(name => supported.has(name));
}

/** Say it only when the device's own player really cannot open the file. */
export function originalMayNotPlay(container: string, device: Readonly<{platform: 'apple' | 'android'}>): boolean {
  return devicePlayerOpens(container, device.platform) === false;
}
