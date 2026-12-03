export type DocCategory = {
  id: string;
  title: string;
  description: string;
  order: number;
};

export const docCategories: DocCategory[] = [
  { id: 'start', title: 'Start here', description: 'How Portico works and the fastest way to get your first library running.', order: 1 },
  { id: 'install', title: 'Install Portico Server', description: 'Pick a machine, install Portico, and finish first-run setup.', order: 2 },
  { id: 'media', title: 'Organize and add media', description: 'Folder layouts, libraries, scanning, and fixing metadata matches.', order: 3 },
  { id: 'watch', title: 'Watch with Portico', description: 'Browsing, search, playback, progress sync, audio tracks, and subtitles.', order: 4 },
  { id: 'remote', title: 'Remote access', description: 'Reach your server securely from outside your home network.', order: 5 },
  { id: 'people', title: 'People and access', description: 'Accounts, profiles, library access, and household limits.', order: 6 },
  { id: 'live-tv', title: 'Live TV and DVR', description: 'Tuners, playlists, guide data, recordings, and tuner conflicts.', order: 7 },
  { id: 'administration', title: 'Server administration', description: 'Dashboard, updates, backups, scheduled tasks, and moving servers.', order: 8 },
  { id: 'clients', title: 'Apps and devices', description: 'Using Portico on the web, phones, tablets, TVs, and streaming devices.', order: 9 },
  { id: 'troubleshooting', title: 'Troubleshooting', description: 'Fixing connection, missing media, buffering, sign-in, and DVR issues.', order: 10 },
  { id: 'security', title: 'Security and privacy', description: 'Sign-in security, direct connections, data retention, and reporting vulnerabilities.', order: 11 },
  { id: 'developers', title: 'Developers', description: 'The MIT-licensed /v1 API, auth flows, client architecture, and bug reports.', order: 12 }
];

export function getDocCategory(id: string) {
  return docCategories.find((category) => category.id === id);
}
