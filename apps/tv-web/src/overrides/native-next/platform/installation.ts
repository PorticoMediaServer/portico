// The TV-web counterpart of `apps/native/src-next/platform/installation.ts`. Without it the build
// falls through to the Fire TV app's replacement, and every LG, Samsung and Xbox installation would
// sign in, and be listed on the server and in the Portico Account, as a Fire TV (`vega`).
import {createNativeInstallationHost} from '../../../../../native/src-next/platform/installation-host';
import {platform} from '../../../platform/active';
import {tvWebInstallationHost} from '../../../platform/installation';

export const beginNativeInstallation = createNativeInstallationHost(tvWebInstallationHost(platform));
