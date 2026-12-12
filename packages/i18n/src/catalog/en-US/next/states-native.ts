/** Platform wording from states.html; shared state copy lives in states.ts. */
export const statesNativeMessages = {
  'next.states.native.galleryTitle': 'Errors, empty states and loading',
  'next.states.native.tvConnectionHelp': 'Make sure your server is awake and this TV is on the same network.',
  'next.states.native.phoneCrashBody': 'Portico ran into an unexpected error. Trying again usually fixes it—nothing you saved was lost.',
  'next.states.native.tvStoppedBody': 'The server ended this stream. Your place is saved at {position}, so Try again picks up right there.',
  'next.states.native.downloadsPlay': 'Your downloads still play',
  'next.states.native.downloadsMore': '{title} and {count, plural, one {# more} other {# more}}',
  'next.states.native.noDownloads': 'Nothing on this phone yet',
  'next.states.native.updateApp': 'Update Portico to keep watching',
  'next.states.native.updateIOSBody': '{server} now needs a newer version of this app. It takes a minute in the App Store, and you stay signed in.',
  'next.states.native.updateAndroidBody': '{server} now needs a newer version of this app. It takes a minute in Google Play, and you stay signed in.',
  'next.states.native.updateServer': 'Your server needs an update',
  'next.states.native.updateServerMemberBody': '{server} needs an update before this app can use it. Ask the server owner.',
  'next.states.native.updateServerAnyBody': '{server} needs an update to work with this app. Its owner can update Portico.',
} as const satisfies Record<`next.states.native.${string}`, string>;
