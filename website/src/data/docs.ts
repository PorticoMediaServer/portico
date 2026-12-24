export type DocCategory = {
  id: string;
  title: string;
  description: string;
  order: number;
};

export const docCategories: DocCategory[] = [
  { id: 'start', title: 'Get started', description: 'Install Portico Server, pick local mode or a Portico Account, and stream in five minutes.', order: 1 },
  { id: 'install', title: 'Install server', description: 'Native installers, Docker and NAS templates, and where Portico keeps its data.', order: 2 },
  { id: 'media', title: 'Libraries & media', description: 'Folder layout, naming rules, metadata providers, matching fixes, and scans.', order: 3 },
  { id: 'clients', title: 'Apps & playback', description: 'Connect screens, Direct Play, hardware transcoding, music, audiobooks, and reading.', order: 4 },
  { id: 'live-tv', title: 'Live TV & DVR', description: 'Add a tuner, map guide data, and schedule one-off or series recordings.', order: 5 },
  { id: 'remote', title: 'Remote access & sharing', description: 'Automatic HTTPS, reverse proxies, inviting family and friends, and profile limits.', order: 6 },
  { id: 'administration', title: 'Administration & security', description: 'Backups, updates, moving servers, troubleshooting, recovery, and security.', order: 7 },
  { id: 'developers', title: 'Developers & API', description: 'The MIT-licensed /v1 HTTP API, auth scopes, client architecture, and issue reporting.', order: 8 }
];

export function getDocCategory(id: string) {
  return docCategories.find((category) => category.id === id);
}
