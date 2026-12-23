import React from 'react';

/**
 * `react-native-webview`, for the reading guest (`kit/reading/ReadingGuestView.tsx`): an inline
 * frame holding the page, sandboxed to scripts only. The TV reader is replaced in this build (its
 * own page override), so this exists for the shared module graph more than for use.
 */
type Source = {uri?: string; html?: string};
type Props = {source?: Source; style?: unknown; testID?: string};

export const WebView = React.forwardRef<HTMLIFrameElement, Props>(function WebView({source, testID}, ref) {
  return <iframe ref={ref} data-testid={testID} sandbox="allow-scripts" src={source?.uri} srcDoc={source?.html}
    style={{border: 0, width: '100%', height: '100%'}}/>;
});
export default WebView;
