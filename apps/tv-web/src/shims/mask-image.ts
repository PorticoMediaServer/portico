/**
 * The CSS alpha mask `masked-view.tsx` draws a view through: the mask element's SVG markup as an
 * image. A browser draws an image file only as a document of its own, so the root needs the SVG
 * namespace; markup rendered from React has none, and without it the image fails and the mask
 * hides everything under it. A mask that is not an SVG document gives no mask at all: the view is
 * drawn whole rather than not at all.
 */
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export type MaskStyle = Readonly<Record<string, string>>;

/** The SVG document for `markup`, or undefined when its root is not `<svg>`. */
export function svgDocument(markup: string): string | undefined {
  const trimmed = markup.trim();
  if (!/^<svg[\s>/]/i.test(trimmed)) return undefined;
  return /^<svg\b[^>]*\sxmlns\s*=/i.test(trimmed) ? trimmed : trimmed.replace(/^<svg/i, `<svg xmlns="${SVG_NAMESPACE}"`);
}

/** The mask style for an SVG mask's markup, stretched over the view, or undefined for no mask. */
export function maskStyle(markup: string): MaskStyle | undefined {
  const document = svgDocument(markup);
  if (!document) return undefined;
  const image = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(document)}")`;
  return {WebkitMaskImage: image, maskImage: image, WebkitMaskSize: '100% 100%', maskSize: '100% 100%', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat'};
}
