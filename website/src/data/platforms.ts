import type { PlatformIconName } from '@/data/downloads';

export type Platform = { name: string; icon: PlatformIconName };

export const serverPlatforms: Platform[] = [
  { name: 'Windows', icon: 'windows' },
  { name: 'macOS', icon: 'apple' },
  { name: 'Linux', icon: 'linux' },
  { name: 'Docker', icon: 'docker' }
];

export const watchPlatforms: Platform[] = [
  { name: 'Apple TV', icon: 'apple' },
  { name: 'iPhone & iPad', icon: 'apple' },
  { name: 'Android', icon: 'android' },
  { name: 'Android TV', icon: 'android' },
  { name: 'Fire TV', icon: 'fire-tv' },
  { name: 'Roku', icon: 'roku' },
  { name: 'LG', icon: 'lg' },
  { name: 'Samsung', icon: 'samsung' },
  { name: 'Desktop', icon: 'desktop' },
  { name: 'Web', icon: 'web' }
];
