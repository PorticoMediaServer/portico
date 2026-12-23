import type {TimeEnvironment} from '../../../../../packages/client-core/src/presentation/kit-model';
import {nativeGuideRegion} from '../../screens/settings-live/guide-presentation';
import type {NativeShellRuntime} from '../../shell/runtime';

/** The words and the clock a programme's times are written with: the viewer's own date locale and 12- or 24-hour choice,
 * as the guide's ruler already uses. The language alone would write 10:30 PM beside the ruler's 22:30. */
export function guideTimeText(text: NativeShellRuntime['text'], timeZone?: string): TimeEnvironment {
  const {locale, hour12} = nativeGuideRegion(text);
  return {...text, locale, ...(timeZone === undefined ? {} : {timeZone}), ...(hour12 === undefined ? {} : {hourCycle: hour12 ? 'h12' : 'h23'})};
}
