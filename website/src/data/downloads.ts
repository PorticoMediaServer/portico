export type PlatformIconName =
  | 'windows'
  | 'apple'
  | 'linux'
  | 'docker'
  | 'android'
  | 'roku'
  | 'lg'
  | 'samsung'
  | 'fire-tv'
  | 'desktop'
  | 'web';

export type DownloadItem = {
  name: string;
  detail: string;
  icon: PlatformIconName;
  action: 'Download' | 'Coming soon';
  href?: string;
};

export type DownloadGroup = {
  title: string;
  description: string;
  items: DownloadItem[];
};

// Published releases on the monorepo. Clicking any installer resolves the latest release asset
// directly from GitHub Releases.
const releaseBase = 'https://github.com/PorticoMediaServer/portico/releases/latest/download';

export const downloadGroups: DownloadGroup[] = [
  {
    title: 'Portico Server',
    description: 'Install it on the computer that holds your media, or one that can reach it over the network.',
    items: [
      { name: 'Windows x64', detail: 'Windows 10 and 11 · Installer (.exe)', icon: 'windows', action: 'Download', href: `${releaseBase}/Portico-Media-Server-Windows-x64-Setup.exe` },
      { name: 'Windows ARM64', detail: 'Windows 11 on ARM', icon: 'windows', action: 'Coming soon' },
      { name: 'macOS', detail: 'Apple silicon · Disk image (.dmg)', icon: 'apple', action: 'Download', href: `${releaseBase}/Portico-Media-Server-macOS-arm64.dmg` },
      { name: 'Linux archive (x64)', detail: 'Distribution-neutral · tar.gz', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-x64.tar.gz` },
      { name: 'Linux archive (ARM64)', detail: 'Distribution-neutral · tar.gz', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-arm64.tar.gz` },
      { name: 'Debian and Ubuntu (x64)', detail: 'Installable · DEB', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-x64.deb` },
      { name: 'Debian and Ubuntu (ARM64)', detail: 'Installable · DEB', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-arm64.deb` },
      { name: 'Fedora and RPM Linux (x64)', detail: 'Installable · RPM', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-x64.rpm` },
      { name: 'Fedora and RPM Linux (ARM64)', detail: 'Installable · RPM', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-media-server-linux-arm64.rpm` },
      { name: 'Docker', detail: 'Multi-architecture image · amd64 and arm64', icon: 'docker', action: 'Download', href: 'https://github.com/PorticoMediaServer/portico/pkgs/container/portico-server' }
    ]
  },
  {
    title: 'Portico Desktop',
    description: 'Dedicated player app for Windows, macOS, and Linux with bundled hardware-accelerated playback.',
    items: [
      { name: 'Windows x64', detail: 'Windows 10 and 11 · Installer (.exe)', icon: 'windows', action: 'Download', href: `${releaseBase}/Portico-Desktop-Windows-x64.exe` },
      { name: 'macOS', detail: 'Apple silicon · Disk image (.dmg)', icon: 'apple', action: 'Download', href: `${releaseBase}/Portico-Desktop-macOS-arm64.dmg` },
      { name: 'Debian and Ubuntu (x64)', detail: 'Installable · DEB', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-desktop-linux-x64.deb` },
      { name: 'Fedora and RPM Linux (x64)', detail: 'Installable · RPM', icon: 'linux', action: 'Download', href: `${releaseBase}/portico-desktop-linux-x64.rpm` }
    ]
  },
  {
    title: 'Phones and tablets',
    description: 'Install Portico on iPhone, iPad or Android, then connect to your server.',
    items: [
      { name: 'iPhone and iPad', detail: 'iOS and iPadOS', icon: 'apple', action: 'Coming soon' },
      { name: 'Android', detail: 'Phones and tablets', icon: 'android', action: 'Coming soon' }
    ]
  },
  {
    title: 'TV and streaming devices',
    description: 'Install the Portico app on your TV or streaming player, then connect to your server.',
    items: [
      { name: 'Apple TV', detail: 'tvOS', icon: 'apple', action: 'Coming soon' },
      { name: 'Android TV', detail: 'Android TV and Google TV', icon: 'android', action: 'Coming soon' },
      { name: 'Fire TV', detail: 'Fire OS and Vega OS', icon: 'fire-tv', action: 'Coming soon' },
      { name: 'Roku', detail: 'Roku streaming players and televisions', icon: 'roku', action: 'Coming soon' },
      { name: 'LG', detail: 'webOS televisions', icon: 'lg', action: 'Coming soon' },
      { name: 'Samsung', detail: 'Tizen televisions', icon: 'samsung', action: 'Coming soon' }
    ]
  }
];
