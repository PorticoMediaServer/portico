@file:OptIn(UnstableApi::class)

package tv.getportico.portico.native

import android.content.Context
import android.media.AudioManager
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.ReactApplicationContext
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/** Verifies PorticoSystemMedia teardown/reload ordering never resurrects a dead session or duplicates "portico.video" (A7 P1-7). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoSystemMediaTest {
  private class StubPlayer : SimpleBasePlayer(Looper.getMainLooper()) {
    override fun getState(): State =
        State.Builder().setAvailableCommands(Player.Commands.EMPTY).setPlaybackState(Player.STATE_READY).build()
  }

  private class UniqueSessionRegistry {
    private val active = LinkedHashSet<String>()
    val created = AtomicInteger(0)
    val released = AtomicInteger(0)

    fun create(player: Player, id: String): PorticoSystemMedia.SessionHandle {
      synchronized(active) {
        if (!active.add(id)) throw IllegalStateException("Session ID must be unique. ID=$id")
      }
      created.incrementAndGet()
      return object : PorticoSystemMedia.SessionHandle {
        private var done = false
        override val player: Player = player
        override fun release() {
          synchronized(active) {
            if (done) return
            done = true
            active.remove(id)
          }
          released.incrementAndGet()
        }
      }
    }

    fun activeCount(): Int = synchronized(active) { active.size }
  }

  private lateinit var app: ReactApplicationContext
  private lateinit var player: StubPlayer
  private lateinit var registry: UniqueSessionRegistry

  @Before fun setUp() {
    PorticoSystemMedia.current = null
    PorticoSystemMedia.activeSessionOwner = null
    app = BridgeReactContext(RuntimeEnvironment.getApplication())
    player = StubPlayer()
    registry = UniqueSessionRegistry()
  }

  @After fun tearDown() {
    PorticoSystemMedia.activeSessionOwner?.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    PorticoSystemMedia.current = null
    PorticoSystemMedia.activeSessionOwner = null
  }

  private fun newModule(activePlayer: () -> Player? = { player }): PorticoSystemMedia =
      PorticoSystemMedia(app).apply {
        playerProvider = activePlayer
        sessionFactory = { _: Context, wrapped: Player, id: String -> registry.create(wrapped, id) }
      }

  private fun noisyReceiverCount(): Int =
      Shadows.shadowOf(RuntimeEnvironment.getApplication()).registeredReceivers.count {
        it.intentFilter.hasAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
      }

  private fun video(id: String) = mapOf<String, Any?>("itemId" to id, "title" to "Movie $id", "subtitle" to "2026")

  @Test fun queuedReattachAndLateSetVideoAfterInvalidateNeverResurrectDeadSession() {
    val first = newModule()
    first.setVideoMap(video("v1"))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(1, registry.activeCount())
    assertEquals(1, noisyReceiverCount())

    // Queue a reattach right before invalidation, then invalidate and also issue a late setVideo.
    first.reattach()
    first.invalidate()
    first.setVideoMap(video("v1-late"))

    // Reload constructs a second instance immediately.
    val second = newModule()
    second.setVideoMap(video("v2"))
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    assertEquals("Exactly one active portico.video session must exist", 1, registry.activeCount())
    assertEquals("No BroadcastReceiver may be leaked by invalidated instance", 1, noisyReceiverCount())
    assertSame(second, PorticoSystemMedia.current)
    assertSame(second, PorticoSystemMedia.activeSessionOwner)

    // Firing reattach again on the dead first instance must remain a no-op.
    first.reattach()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(1, registry.activeCount())
    assertEquals(1, noisyReceiverCount())

    second.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(0, registry.activeCount())
    assertEquals(0, noisyReceiverCount())
    assertNull(PorticoSystemMedia.current)
    assertNull(PorticoSystemMedia.activeSessionOwner)
  }

  @Test fun offMainThreadInvalidateBeforeReloadNeverThrowsDuplicateSessionId() {
    val first = newModule()
    first.setVideoMap(video("v1"))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(1, registry.activeCount())

    val failure = AtomicReference<Throwable?>()
    val invalidated = CountDownLatch(1)
    val thread = Thread {
      try {
        // React Native tears down modules off the main thread.
        first.reattach()
        first.invalidate()
        first.reattach()
        first.setVideoMap(video("v1-stale"))
      } catch (t: Throwable) {
        failure.set(t)
      } finally {
        invalidated.countDown()
      }
    }
    thread.start()
    assertTrue(invalidated.await(5, TimeUnit.SECONDS))
    thread.join(5_000)
    assertNull(failure.get())

    val second = newModule()
    second.setVideoMap(video("v2"))
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    assertEquals(1, registry.activeCount())
    assertEquals(1, noisyReceiverCount())
    assertSame(second, PorticoSystemMedia.activeSessionOwner)

    second.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(0, registry.activeCount())
    assertEquals(0, noisyReceiverCount())
  }

  @Test fun rapidReloadInterleavingLeavesZeroLeakedSessionsOrReceivers() {
    var previous = newModule()
    previous.setVideoMap(video("init"))
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    for (round in 1..20) {
      val dying = previous
      val done = CountDownLatch(1)
      val worker = Thread {
        dying.reattach()
        dying.invalidate()
        dying.setVideoMap(video("stale-$round"))
        dying.reattach()
        done.countDown()
      }
      worker.start()
      val replacement = newModule()
      replacement.setVideoMap(video("live-$round"))
      assertTrue(done.await(5, TimeUnit.SECONDS))
      worker.join(5_000)
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      assertEquals(1, registry.activeCount())
      assertEquals(1, noisyReceiverCount())
      previous = replacement
    }

    previous.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(0, registry.activeCount())
    assertEquals(0, noisyReceiverCount())
    assertEquals(registry.created.get(), registry.released.get())
  }
}
