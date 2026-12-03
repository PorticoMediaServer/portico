/** A stored or explicit choice wins; first use defaults to the guide across all viewports. */
export function guideViewChoice(explicit: 'guide' | 'list' | undefined, remembered: 'guide' | 'list' | undefined, _width: number, _height: number): 'guide' | 'list' {
  return explicit ?? remembered ?? 'guide';
}
