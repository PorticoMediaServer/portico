/**
 * en-US copy for owner tools that reached every client: moving someone's playback to a point,
 * the title a remembered playback problem belongs to, whose a tuner is, a source's own import
 * limits, the subtitle provider's account, what an administrator may do, and merging titles on
 * a phone. Merged into `enUS` statically.
 */
export const ownerParityMessages = {
  // ── Watching now: a position bar for playback on another device ──
  'web.nowPlaying.positionOf': 'At {position} of {duration}',
  'web.nowPlaying.moveTo': 'Move to…',
  'web.nowPlaying.moveTitle': 'Move “{title}”',
  'web.nowPlaying.moveConfirm': 'Move here',
  // ── Streaming › Playback problems ──
  // ── Live TV › Recording › Tuners ──
  'server.tuners.whoseProfile': '{profile} ({account})',
  // ── Live TV › a source › Import limits ──
  // ── Metadata › Subtitles found online ──
  'server.metadata.openSubtitlesGetKey': 'Get a key at OpenSubtitles.com',
  'server.metadata.openSubtitlesKey': 'OpenSubtitles API key',
  'server.metadata.openSubtitlesUser': 'OpenSubtitles username',
  'server.metadata.openSubtitlesPassword': 'OpenSubtitles password',
  'server.metadata.openSubtitlesAccountHelp': 'OpenSubtitles lets signed-in accounts download, and counts downloads per account each day.',
  'server.metadata.openSubtitlesKeyOwn': 'Your key is saved',
  'server.metadata.openSubtitlesKeyEnvironment': 'Set in the server’s environment',
  'server.metadata.openSubtitlesKeyNone': 'No key yet',
  'server.metadata.openSubtitlesPasswordSaved': 'A password is saved',
  'server.metadata.openSubtitlesRemoveKey': 'Remove my key',
  // The connection: set up, working, refused and why, downloads left today.
  'server.metadata.openSubtitlesConnection': 'Connection',
  'server.metadata.openSubtitlesTest': 'Test connection',
  'server.metadata.openSubtitlesTesting': 'Testing…',
  'server.metadata.openSubtitlesTestUnsaved': 'Save your changes, then test them.',
  'server.metadata.openSubtitlesNotSetUp': 'Not set up. Add your OpenSubtitles API key to search for subtitles.',
  'server.metadata.openSubtitlesKeyUnreadable': 'Your OpenSubtitles key and account can no longer be read on this server. Enter them again to search for subtitles.',
  'server.metadata.openSubtitlesNotTested': 'Not tested yet',
  'server.metadata.openSubtitlesSignedIn': 'Signed in and working',
  'server.metadata.openSubtitlesKeyWorks': 'API key works. Add your OpenSubtitles account to enable downloads.',
  'server.metadata.openSubtitlesKeyRejected': 'OpenSubtitles refused Portico’s API access. Check the API key and application access, then test again.',
  'server.metadata.openSubtitlesAccountRejected': 'OpenSubtitles refused the account sign-in. Check the OpenSubtitles.com username and password, save, and test again.',
  'server.metadata.openSubtitlesNeedsAccount': 'Searching works, but OpenSubtitles only lets signed-in accounts download. Add your username and password.',
  'server.metadata.openSubtitlesNoPassword': 'Add the account’s password to sign in.',
  'server.metadata.openSubtitlesQuotaUsed': 'Daily download limit reached. Resets at {time}.',
  'server.metadata.openSubtitlesSlowDown': 'OpenSubtitles asked Portico to wait until {time}.',
  'server.metadata.openSubtitlesLater': 'OpenSubtitles asked Portico to wait. Try again later.',
  'server.metadata.openSubtitlesUnreachable': 'Can’t reach OpenSubtitles right now. Try again in a moment.',
  'server.metadata.openSubtitlesDownloadsOf': '{remaining} of {allowed, plural, one {# download} other {# downloads}} left today',
  'server.metadata.openSubtitlesDownloadsLeft': '{remaining, plural, one {# download} other {# downloads}} left today',
  // ── Profiles: forgetting the devices that remember one ──
  'profile.devicesForgotten': 'Devices that remembered {name} will ask for its PIN again.',
  // ── Merging titles from a phone ──
  'title.merge.find': 'Title to merge with',
  'title.merge.none': 'No other title matches.',
  'title.merge.action': 'Merge with another title…',
  // ── Owner wording on phones and tablets: each says what it is, not the nearest phrase ──
  'api.tokens.share': 'Share or copy the token',
  'api.mcp.shareAddress': 'Share or copy the address',
  'server.dashboard.freeSpace': 'Free space',
  'server.dashboard.porticoFiles': 'Portico’s own files',
} as const;
