#import <UIKit/UIKit.h>

/// Paints a new window in the app's ink before React Native starts in it. A window and the views
/// React Native puts in it take the system's own background until something is drawn, and any
/// frame shown before that is a white flash between the launch screen and the app.
FOUNDATION_EXPORT void PorticoBootPrepareWindow(UIWindow *window);

/// Covers the React host window with the launch storyboard's own view, so the system's launch
/// screen, this cover and React's first screen are the same pixels. `PorticoRuntime.bootDrawn`
/// (React's first frame) removes it without animation. Called once, after React Native has
/// started in the window.
FOUNDATION_EXPORT void PorticoBootCoverInstall(UIWindow *window);
