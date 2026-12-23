@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package tv.getportico.portico.native

import android.app.Activity
import android.os.Looper
import android.view.View
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.exoplayer.ExoPlayer
import com.facebook.react.bridge.JavaOnlyMap
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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

/** What a title that is starting owes JavaScript and the picture: an answer to its seek, and its own shape. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoStartingPlaybackTest {
  private val server = MockWebServer()
  private lateinit var controller: PorticoPlaybackController
  private lateinit var lease: String
  private val facts = ArrayList<Map<String, Any?>>()

  @Before fun setUp() {
    repeat(8) { server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) }
    server.start()
    controller = PorticoPlaybackController(RuntimeEnvironment.getApplication())
    controller.encodeFact = { facts.add(HashMap(it)); JavaOnlyMap() }
    controller.onFact = {}
    lease = controller.acquire("screen")!!["lease"] as String
  }

  @After fun tearDown() {
    controller.invalidate()
    idle()
    runCatching { server.shutdown() }
  }

  private fun idle() = Shadows.shadowOf(Looper.getMainLooper()).idle()
  private fun set(name: String, value: Any?) =
      PorticoPlaybackController::class.java.getDeclaredField(name).apply { isAccessible = true }.set(controller, value)

  private fun answers() = facts.map { it["type"] }.filter { it != "rateStatus" }

  private fun command(revision: Int, seek: Int?, item: String = "film", generation: Int = 1, intent: Int = 1) {
    assertNull(controller.accept(mapOf(
        "binding" to mapOf("lease" to lease, "intentId" to intent.toDouble(), "sessionId" to "s$intent", "generation" to generation.toDouble(), "itemId" to item),
        "source" to server.url("/v1/media/$item.mkv").toString(), "paused" to false, "rate" to 1.0, "commandRevision" to revision.toDouble(),
        "pendingSeek" to seek?.let { mapOf("revision" to it.toDouble(), "positionSeconds" to 0.0) })))
    idle()
  }

  /** The title has loaded and its opening seek was answered under the command in force. */
  private fun started(answeredAt: Long) {
    val real = checkNotNull(controller.player)
    set("player", Proxy.newProxyInstance(javaClass.classLoader, arrayOf(ExoPlayer::class.java)) { _, method, args ->
      if (method.name == "getPlaybackState") Player.STATE_READY
      else try { method.invoke(real, *(args ?: emptyArray())) } catch (failure: InvocationTargetException) { throw failure.targetException }
    })
    set("readyAnnounced", true)
    set("seekRevision", 1L)
    set("seekAnsweredAt", answeredAt)
    set("seeking", false)
    set("seekWait", null)
    facts.clear()
  }

  @Test fun aCommandThatCrossesTheSeeksAnswerIsAnsweredAgain() {
    command(revision = 1, seek = 1)
    started(answeredAt = 1)

    command(revision = 2, seek = 1)
    assertEquals(listOf("ready", "seekApplied"), answers())
    assertTrue("JavaScript only reads what was sent under its newest command", facts.all { it["lastCommandRevision"] == 2.0 })
    assertFalse(controller.player!!.playWhenReady)

    command(revision = 3, seek = null)
    assertTrue("nothing holds the title once JavaScript has its answer", controller.player!!.playWhenReady)
  }

  @Test fun anAnswerIsNotRepeatedUnderTheCommandThatGotIt() {
    command(revision = 1, seek = 1)
    started(answeredAt = 1)
    command(revision = 2, seek = 1)
    facts.clear()
    PorticoPlaybackController::class.java.getDeclaredMethod("applyPendingSeek").apply { isAccessible = true }.invoke(controller)
    assertEquals(emptyList<Any?>(), answers())
  }

  @Test fun aPresentationIsOfferedToAnotherWindowOnlyWhileNothingIsPending() {
    command(revision = 1, seek = 1)
    started(answeredAt = 1)
    assertNull(controller.externalPresentationBinding())
    command(revision = 2, seek = null)
    assertEquals(
        mapOf("lease" to lease, "intentId" to 1.0, "sessionId" to "s1", "generation" to 1.0, "itemId" to "film"),
        controller.externalPresentationBinding())
  }

  @Test fun anotherTitleDoesNotTakeTheShapeOfTheLastOne() {
    command(revision = 1, seek = null)
    set("videoSize", VideoSize(1440, 1080))
    var told = 0
    controller.videoSizeListeners.add { told++ }

    command(revision = 2, seek = null, generation = 2)
    assertEquals("the same title planned again keeps its shape", 1440, controller.videoSize.width)
    command(revision = 3, seek = null, item = "other", intent = 2)
    assertEquals(VideoSize.UNKNOWN, controller.videoSize)
    assertEquals(1, told)
  }

  @Test fun thePictureIsPlacedWhenItsShapeArrivesAfterTheLayout() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    val stage = PorticoVideoStage(activity)
    activity.setContentView(stage)
    stage.measure(View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.EXACTLY))
    stage.layout(0, 0, 1000, 2000)
    stage.fit(controller)
    set("videoSize", VideoSize(1920, 1080))
    stage.fit(controller)
    assertEquals(1000, stage.surface.width)
    assertEquals(563, stage.surface.height)
    set("videoSize", VideoSize(1440, 1080))
    stage.fit(controller)
    assertEquals(750, stage.surface.height)
  }

  @Test fun aViewIsToldWhenThePlayerIsMadeAfterIt() {
    val held = PorticoPlaybackController.shared
    var told = 0
    val listener: () -> Unit = { told++ }
    try {
      PorticoPlaybackController.shared = null
      PorticoPlaybackController.sharedListeners.add(listener)
      PorticoPlaybackController.shared = controller
      assertEquals(1, told)
      assertNotNull(PorticoPlaybackController.shared)
    } finally {
      PorticoPlaybackController.sharedListeners.remove(listener)
      PorticoPlaybackController.shared = held
    }
  }
}
