// The TV-web counterpart of `apps/native/src-next/platform/device-platform.ts`: what this device is,
// for everything that has to name it. A television browser reports neither Apple's nor Android's
// operating system, so the family's platform adapter says it, once, and every screen, sign-in
// request and report reads it from this file.
import type {MessageId} from '../../../../../../packages/i18n/src/index';
import type {DestinationPlatform} from '../../../../../../packages/client-core/src/presentation/destinations';
import type {DevicePlatform} from '../../../../../native/src-next/platform/device-platform';
import {platform} from '../../../platform/active';

export type {DevicePlatform};

/** A television, never a tablet. */
export const isTablet: boolean = false;

/** The kind of device this is, as the server keeps settings for each kind. */
export const nativeDeviceClass: 'mobile' | 'tablet' | 'television' = 'television';

/** The platform word servers and the Portico Account record for this device (`webos`, `tizen`, …). */
export const devicePlatform: DevicePlatform = platform.platformId;
export const installationPlatform: DevicePlatform | 'ipados' = devicePlatform;

/** The capability document is the TV-web one (`media/capability.ts`), not Android's. */
export const androidFamily: 'android' | 'androidtv' | 'firetv' | undefined = undefined;

/** What to call the device when it has no name of its own. A product name; not translated. */
export const deviceModelName: string = platform.deviceKindName;

/** The device noun in copy: "this LG TV". */
export const deviceNoun: MessageId = platform.deviceNoun;

/** "Play on" is asked as for any television: it plays what it is sent and sends nothing on. */
export const playOnPlatform: DestinationPlatform = platform.platformId;

/** No AirPlay and no Picture in Picture in a television browser. */
export const hasAirPlay: boolean = false;
export const hasPictureInPicture: boolean = false;

/** A television browser cannot say what the panel shows or the receiver plays: the viewer does, in Settings. */
export const declaresOutputs: boolean = true;
