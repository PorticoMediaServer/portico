import React, {forwardRef, useMemo} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {View, type ViewProps} from 'react-native';

/**
 * `@react-native-masked-view/masked-view` in a TV browser. The shared kit's masks are SVG
 * gradients (`platform/ArtworkAlphaMask.tsx`, the browse toolbar's edge fades); the mask element is
 * drawn once to SVG markup and used as a CSS alpha mask stretched over the view, which the browser
 * composites on the graphics chip with nothing running per frame.
 */
type Props = ViewProps & {maskElement: React.ReactElement; androidRenderingMode?: string; children?: React.ReactNode};

export default forwardRef<unknown, Props>(function MaskedView({maskElement, androidRenderingMode: _mode, style, children, ...view}, ref) {
  const mask = useMemo(() => {
    if (!React.isValidElement(maskElement)) return undefined;
    const image = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderToStaticMarkup(maskElement))}")`;
    return {WebkitMaskImage: image, maskImage: image, WebkitMaskSize: '100% 100%', maskSize: '100% 100%', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat'};
  }, [maskElement]);
  return <View {...view} ref={ref as never} style={mask ? [style, mask as object] : style}>{children}</View>;
});
