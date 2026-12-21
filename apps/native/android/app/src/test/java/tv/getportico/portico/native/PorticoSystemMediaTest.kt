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
        State.Builder().setAvailableCommands(Player.Commands.EMPTY).setPlaybackState(Player.STATE_IDLE).build()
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

  @Test fun repeatedUnchangedVideoMetadataSuppressesRedundantMediaSessionNotifications() {
    val metadataEvents = AtomicInteger(0)
    val commandEvents = AtomicInteger(0)
    val mod = PorticoSystemMedia(app).apply {
      playerProvider = { player }
      sessionFactory = { _: Context, wrapped: Player, id: String ->
        wrapped.addListener(object : Player.Listener {
          override fun onMediaMetadataChanged(mediaMetadata: androidx.media3.common.MediaMetadata) {
            metadataEvents.incrementAndGet()
          }
          override fun onAvailableCommandsChanged(availableCommands: Player.Commands) {
            commandEvents.incrementAndGet()
          }
        })
        registry.create(wrapped, id)
      }
    }

    mod.setVideoMap(video("v1") + mapOf("canNext" to true, "canPrevious" to false, "durationSeconds" to 120.0))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(1, metadataEvents.get())
    assertEquals(1, commandEvents.get())

    // Repeated calls with identical metadata and commands (e.g. progress/duration refresh) emit zero IPC updates.
    mod.setVideoMap(video("v1") + mapOf("canNext" to true, "canPrevious" to false, "durationSeconds" to 121.0))
    mod.setVideoMap(video("v1") + mapOf("canNext" to true, "canPrevious" to false, "durationSeconds" to 122.0))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals("unchanged metadata must not re-notify MediaSession", 1, metadataEvents.get())
    assertEquals("unchanged commands must not re-notify MediaSession", 1, commandEvents.get())

    // Real title change triggers metadata update without redundant command update.
    mod.setVideoMap(video("v2") + mapOf("canNext" to true, "canPrevious" to false))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(2, metadataEvents.get())
    assertEquals(1, commandEvents.get())

    // Real command change triggers command update without redundant metadata update.
    mod.setVideoMap(video("v2") + mapOf("canNext" to true, "canPrevious" to true))
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(2, metadataEvents.get())
    assertEquals(2, commandEvents.get())

    mod.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
  }

  @Test fun listeningSessionDeduperSkipsSteadyProgressTicksAndEmitsRealTransitions() {
    fun state(
      sessionId: String = "s1",
      title: String = "Track 1",
      positionMs: Long = 10_000L,
      playing: Boolean = true,
      buffering: Boolean = false,
      ended: Boolean = false,
      rate: Float = 1.0f,
      artwork: ByteArray? = null,
    ) = PorticoListeningOwner.SystemState(
        sessionId = sessionId, title = title, artist = "Artist", album = "Album", artwork = artwork,
        durationMs = 180_000L, positionMs = positionMs, playing = playing, buffering = buffering,
        ended = ended, rate = rate, queue = true, skipBackMs = 15_000L, skipForwardMs = 30_000L,
    )

    val initial = state(positionMs = 10_000L)
    assertTrue(PorticoListeningSession.shouldPublishState(null, initial, 0L))
    // 500 ms later at 1.0x -> expected 10_500 ms: steady playback tick must be skipped.
    assertFalse(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L), 500L))
    assertFalse(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 13_050L), 3_000L))
    // Seek jump (>= 1500 ms off extrapolated position) must publish.
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 45_000L), 500L))
    // Play/pause, rate, buffering, ended, metadata, and artwork transitions must publish.
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, playing = false), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, rate = 1.5f), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, buffering = true), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, ended = true), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, title = "Track 2"), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, state(positionMs = 10_500L, artwork = byteArrayOf(1, 2, 3)), 500L))
    assertTrue(PorticoListeningSession.shouldPublishState(initial, null, 500L))
    assertFalse(PorticoListeningSession.shouldPublishState(null, null, 500L))
  }

  @Test fun videoProxyOmitsTimelineCommandAndKeepsMetadataAndCurrentMediaItem() {
    val richPlayer = object : SimpleBasePlayer(Looper.getMainLooper()) {
      override fun getState(): State = State.Builder()
          .setAvailableCommands(
              Player.Commands.Builder()
                  .addAll(
                      Player.COMMAND_PLAY_PAUSE,
                      Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
                      Player.COMMAND_GET_TIMELINE,
                      Player.COMMAND_GET_METADATA,
                      Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                  )
                  .build(),
          )
          .setPlaybackState(Player.STATE_IDLE)
          .build()
    }
    val captured = AtomicReference<Player?>()
    val mod = PorticoSystemMedia(app).apply {
      playerProvider = { richPlayer }
      sessionFactory = { _: Context, wrapped: Player, id: String ->
        captured.set(wrapped)
        registry.create(wrapped, id)
      }
    }
    mod.setVideoMap(video("v1") + mapOf("canNext" to true, "canPrevious" to false))
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    val proxy = captured.get()
    assertNotNull(proxy)
    val commands = proxy!!.availableCommands
    assertFalse(
        "video proxy must omit COMMAND_GET_TIMELINE to avoid synthetic legacy queue metadata mismatch",
        commands.contains(Player.COMMAND_GET_TIMELINE),
    )
    assertFalse(proxy.isCommandAvailable(Player.COMMAND_GET_TIMELINE))
    assertTrue(commands.contains(Player.COMMAND_GET_CURRENT_MEDIA_ITEM))
    assertTrue(commands.contains(Player.COMMAND_GET_METADATA))
    assertTrue(commands.contains(Player.COMMAND_PLAY_PAUSE))
    assertTrue(commands.contains(Player.COMMAND_SEEK_TO_NEXT))
    assertFalse(commands.contains(Player.COMMAND_SEEK_TO_PREVIOUS))

    mod.invalidate()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
  }

  @Test fun videoMediaSessionDisablesPeriodicPositionUpdates() {
    val mod = newModule()
    val session = mod.buildMediaSession(app, player, "portico.video.test.periodic")
    try {
      val implField = session.javaClass.getDeclaredField("impl").apply { isAccessible = true }
      val impl = implField.get(session)!!
      val periodicField = impl.javaClass.getDeclaredField("isPeriodicPositionUpdateEnabled").apply { isAccessible = true }
      assertEquals(false, periodicField.getBoolean(impl))
    } finally {
      session.release()
      mod.invalidate()
      Shadows.shadowOf(Looper.getMainLooper()).idle()
    }
  }
}
