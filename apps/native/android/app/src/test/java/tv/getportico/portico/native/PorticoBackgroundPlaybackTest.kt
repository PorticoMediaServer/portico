@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package tv.getportico.portico.native

import android.app.Activity
import android.os.Looper
import android.view.ViewGroup
import androidx.media3.common.Player
import java.time.Duration
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/** A video waiting behind another app gives its memory back and is prepared again where it was. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoBackgroundPlaybackTest {
  private val server = MockWebServer()
  private lateinit var controller: PorticoPlaybackController

  @Before fun setUp() {
    // A source that is being opened and never answers keeps the player preparing, with its item.
    repeat(8) { server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) }
    server.start()
    controller = PorticoPlaybackController(RuntimeEnvironment.getApplication())
  }

  @After fun tearDown() {
    controller.invalidate()
    idle()
    runCatching { server.shutdown() }
  }

  private fun idle() = Shadows.shadowOf(Looper.getMainLooper()).idle()
  private fun after(milliseconds: Long) = Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
  private fun visible(value: Boolean) { PorticoAppVisibility.listeners.toList().forEach { it(value) }; idle() }

  /** The film as it stands once it has started: this source gives the player nothing to announce it with. */
  private fun play(): Player {
    val lease = controller.acquire("screen")!!["lease"] as String
    val refused = controller.accept(mapOf(
        "binding" to mapOf("lease" to lease, "intentId" to 1.0, "sessionId" to "s1", "generation" to 1.0, "itemId" to "film"),
        "source" to server.url("/v1/media/film.mkv").toString(), "paused" to false, "rate" to 1.0, "commandRevision" to 1.0))
    assertNull(refused)
    idle()
    val player = checkNotNull(controller.player)
    player.seekTo(42_000L)
    PorticoPlaybackController::class.java.getDeclaredField("readyAnnounced").apply { isAccessible = true }.setBoolean(controller, true)
    assertEquals(Player.STATE_BUFFERING, player.playbackState)
    return player
  }

  @Test fun aFilmLeftBehindIsReleasedAfterAWhileAndPreparedAgainAtItsPlace() {
    val player = play()
    visible(false)
    assertFalse(player.playWhenReady)
    after(PorticoPlaybackController.LOW_MEMORY_BACKGROUND_GRACE_MS - 5_000L)
    assertEquals("a short absence keeps the film ready", Player.STATE_BUFFERING, player.playbackState)
    after(PorticoPlaybackController.BACKGROUND_GRACE_MS)
    assertEquals(Player.STATE_IDLE, player.playbackState)
    assertEquals("its place is still known while it is away", 42.0, controller.sourcePosition(), 0.01)

    visible(true)
    assertEquals(Player.STATE_BUFFERING, player.playbackState)
    assertEquals(42_000L, player.currentPosition)
  }

  @Test fun memoryPressureReleasesAtOnceButNeverAFilmOnScreen() {
    val player = play()
    controller.releaseInBackground()
    assertEquals(Player.STATE_BUFFERING, player.playbackState)
    visible(false)
    controller.releaseInBackground()
    assertEquals(Player.STATE_IDLE, player.playbackState)
  }

  @Test fun comingBackInTimeCancelsTheRelease() {
    val player = play()
    visible(false)
    visible(true)
    after(PorticoPlaybackController.BACKGROUND_GRACE_MS * 2)
    assertEquals(Player.STATE_BUFFERING, player.playbackState)
  }

  @Test fun theSmallWindowClosesEvenWhenItsPlayerHasGone() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    val content = activity.findViewById<ViewGroup>(android.R.id.content)
    val children = content.childCount
    val held = PorticoPlaybackController.shared
    try {
      PorticoPlaybackController.shared = controller
      PorticoPictureInPicture.changed(activity, inPictureInPicture = true, visible = true)
      assertTrue(PorticoPictureInPicture.active)
      assertEquals(children + 1, content.childCount)
      val listeners = controller.subtitleListeners.size

      PorticoPlaybackController.shared = null
      PorticoPictureInPicture.changed(activity, inPictureInPicture = false, visible = true)
      assertFalse("every later player view would leave the picture to a window that is gone", PorticoPictureInPicture.active)
      assertEquals(children, content.childCount)
      assertEquals("the old player is no longer listened to", listeners - 1, controller.subtitleListeners.size)
    } finally {
      PorticoPlaybackController.shared = held
    }
  }
}
