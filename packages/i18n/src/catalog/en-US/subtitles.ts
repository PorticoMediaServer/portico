/**
 * en-US messages for subtitles the player draws itself (styled and image subtitles) and for the
 * "up next" card shown during the credits, and for subtitles found online. Merged into `enUS`
 * statically like `web.ts`.
 */
export const drawnSubtitleMessages = {
  // ── Subtitles found online: the attribution OpenSubtitles asks for, and its refusals ──
  'player.opt.providedByOpenSubtitles': 'Subtitles provided by OpenSubtitles.com',
  'subtitles.error.providerNotConfigured': 'Subtitle search needs an OpenSubtitles key and account. Ask the owner to finish setting them up.',
  'subtitles.error.providerKeyRequired': 'Subtitle search needs an OpenSubtitles key. Ask the owner to add their key.',
  'subtitles.error.providerAccountRequired': 'Subtitle search needs an OpenSubtitles account. Ask the owner to add their account details.',
  'subtitles.error.providerKeyRejected': 'OpenSubtitles refused this server’s API access. Ask the owner to check its key and application access.',
  'subtitles.error.providerSignInFailed': 'OpenSubtitles didn’t accept this server’s account. Ask the owner to check it.',
  'subtitles.error.providerSignInRequired': 'OpenSubtitles only lets signed-in accounts download. Ask the owner to add an account.',
  'subtitles.error.providerQuota': 'This server has used today’s OpenSubtitles downloads. They start again at {time}.',
  'subtitles.error.providerQuotaLater': 'This server has used today’s OpenSubtitles downloads. Try again tomorrow.',
  'subtitles.error.providerBusy': 'OpenSubtitles is busy. Try again in a moment.',
  'player.subtitles.positionReset': 'Reset',
  'next.subtitles.image.noPictures': 'This subtitle track can’t be displayed.',
  'next.subtitles.image.unreadable': 'This subtitle could not be read.',
  'player.subtitles.forcedOnly': 'Forced only',
  'player.subtitles.forcedOnlyHelp': 'Show only the lines marked forced: foreign dialogue and signs',
  'player.upNext.duringCredits': 'Up next',
  'player.upNext.playNow': 'Play now',
  'player.upNext.watchCredits': 'Watch credits',
  'player.upNext.notNow': 'Not now',
  'player.upNext.startsIn': 'Starts in {time}',
  'player.upNext.startsAfterScene': 'Starts in {time}, after the scene',
  'player.upNext.sceneAfterCredits': 'There’s a scene after the credits. Skip credits jumps straight to it.',
  'player.upNext.playingIn': 'Playing in {seconds}s',
  'player.ended.outsideHours': 'This account can’t be used at this time of day, so playback stopped. Try again during its allowed hours.',
  'player.ended.terminated': 'The server owner stopped this playback.',
  'player.ended.transferred': 'Playback continued on another device.',
  'player.ended.leaseExpired': 'The stream disconnected. Play again to continue.',
  'player.ended.replaced': 'This playback was replaced by a newer one.',
  'player.ended.restored': 'The server was restored from a backup. Play again to continue.',
  'player.ended.pausedTimeout': 'Playback stopped after a long pause.',
  'player.ended.other': 'Playback was stopped on another device.',
} as const satisfies Record<string, string>;
