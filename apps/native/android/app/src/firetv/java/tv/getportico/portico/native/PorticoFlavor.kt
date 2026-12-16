package tv.getportico.portico.native

import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext

/**
 * What only one build has. Fire OS has neither Google Play services (Cast) nor Android TV's
 * TvContract home-screen channels (PorticoTopShelf), so this build registers neither module; the
 * shared code hides features whose native modules are absent.
 */
internal fun flavorModules(@Suppress("UNUSED_PARAMETER") context: ReactApplicationContext): List<NativeModule> = emptyList()
