import React, {forwardRef, useMemo} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {View, type ViewProps} from 'react-native';
import {maskStyle} from './mask-image';

/**
 * `@react-native-masked-view/masked-view` in a TV browser. The shared kit's masks are SVG
 * gradients (`platform/ArtworkAlphaMask.tsx`, the browse toolbar's edge fades); the mask element is
 * drawn once to SVG markup and used as a CSS alpha mask stretched over the view (`mask-image.ts`),
 * which the browser composites on the graphics chip with nothing running per frame. A mask that
 * cannot be drawn that way leaves the view unmasked.
 */
type Props = ViewProps & {maskElement: React.ReactElement; androidRenderingMode?: string; children?: React.ReactNode};

function markupOf(element: React.ReactElement): string {
  try {
    return renderToStaticMarkup(element);
  } catch {
    return '';
  }
}

export default forwardRef<unknown, Props>(function MaskedView({maskElement, androidRenderingMode: _mode, style, children, ...view}, ref) {
  const mask = useMemo(() => (React.isValidElement(maskElement) ? maskStyle(markupOf(maskElement)) : undefined), [maskElement]);
  return <View {...view} ref={ref as never} style={mask ? [style, mask as object] : style}>{children}</View>;
});
