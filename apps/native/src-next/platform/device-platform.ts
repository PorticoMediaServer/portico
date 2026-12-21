import {Dimensions, NativeModules, Platform} from 'react-native';
import type {MessageId} from '../../../../packages/i18n/src/index';
import type {DestinationPlatform} from '../../../../packages/client-core/src/presentation/destinations';

/**
 * What this device is, for everything that has to name it: the platform word the servers
 * record, the model an approval screen falls back to, the noun Settings uses, and whether a
 * handheld is a tablet. Screens never ask the operating system; they ask this.
 */
const android = Platform.OS === 'android';
const amazon = android && String((Platform.constants as {Manufacturer?: string} | undefined)?.Manufacturer ?? '').toLowerCase() === 'amazon';

/** A tablet-class handheld: an iPad, or an Android device at least 600 points across its short side. */
const screen = android ? Dimensions?.get?.('screen') : undefined;
export const isTablet: boolean = !Platform.isTV && (android
  ? !!screen && Math.min(screen.width, screen.height) >= 600
  : (Platform as {isPad?: boolean}).isPad === true);

/** The kind of device this is, as the server keeps settings for each kind: a tablet keeps its own,
 * apart from a phone, because reading layouts and text sizes differ between the two. */
export const nativeDeviceClass: 'mobile' | 'tablet' | 'television' = Platform.isTV ? 'television' : isTablet ? 'tablet' : 'mobile';

/**
 * `vega` is a Fire TV on Vega OS: only the Vega app announces it (its own `device-platform.ts`).
 * `webos`, `tizen`, `xbox` and `tv-web` are the TV-web family (`apps/tv-web`): LG, Samsung, Xbox and
 * the generic TV browser build, each announced by its platform adapter.
 */
export type DevicePlatform = 'tvos' | 'ios' | 'androidtv' | 'firetv' | 'android' | 'vega' | 'webos' | 'tizen' | 'xbox' | 'tv-web';

/** The platform a device announces itself as. Fire TV is Android TV on Amazon hardware. */
export const devicePlatform: DevicePlatform = Platform.isTV ? (amazon ? 'firetv' : android ? 'androidtv' : 'tvos') : android ? 'android' : 'ios';

/** The same, for an installation's identity, where an iPad says so. */
export const installationPlatform: DevicePlatform | 'ipados' = devicePlatform === 'ios' && isTablet ? 'ipados' : devicePlatform;

/** The capability profile's client family (client-core `androidProfile`), or undefined on Apple. */
export const androidFamily: 'android' | 'androidtv' | 'firetv' | undefined = android ? (Platform.isTV ? (amazon ? 'firetv' : 'androidtv') : 'android') : undefined;

/** What to call the device when it has no name of its own. Product names; not translated. */
export const deviceModelName: string = Platform.isTV
  ? (amazon ? 'Fire TV' : android ? 'Android TV' : 'Apple TV')
  : android ? (isTablet ? 'Android tablet' : 'Android phone') : isTablet ? 'iPad' : 'iPhone';

/** The device noun in copy: "this iPhone", "this tablet", "this Fire TV". */
export const deviceNoun: MessageId = Platform.isTV
  ? (amazon ? 'device.noun.fireTV' : android ? 'device.noun.androidTV' : 'device.noun.appleTV')
  : android ? (isTablet ? 'device.noun.tablet' : 'device.noun.phone') : isTablet ? 'device.noun.iPad' : 'device.noun.iPhone';

/** The platform "Play on" is offered for (client-core `playOnDestinations`). */
export const playOnPlatform: DestinationPlatform = devicePlatform === 'ios' ? (isTablet ? 'ipados' : 'ios') : devicePlatform;

/** The system AirPlay picker exists on iPhone and iPad only. */
export const hasAirPlay: boolean = !android && !Platform.isTV;

/** Picture in Picture: iPhone and iPad, and Android phones and tablets. Never a television. */
export const hasPictureInPicture: boolean = !Platform.isTV && NativeModules.PorticoRuntime?.pictureInPictureSupported === true;

/** Whether the viewer says what the TV shows and plays (HDR, surround) because the device cannot
 * tell. Apple and Android detect them; Vega says yes. */
export const declaresOutputs: boolean = false;
