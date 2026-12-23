@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package tv.getportico.portico.native

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.session.MediaController
import com.google.common.util.concurrent.Futures
import java.io.File
import java.time.Duration
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/** What the listening owner saves is written off the main thread, and nothing that depends on it goes first. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoListeningOwnerTest {
  @get:Rule val temporary = TemporaryFolder()

  private class Records : PorticoRecordStore.Environment() {
    override val apiLevel: Int = 31
    @Volatile var full = false
    val threads: MutableSet<Thread> = Collections.synchronizedSet(HashSet())
    val written = java.util.concurrent.atomic.AtomicInteger()
    private val key: SecretKey = SecretKeySpec(ByteArray(32) { (it + 7).toByte() }, "AES")
    override fun readKey(): SecretKey { threads.add(Thread.currentThread()); return key }
    override fun createKey(): SecretKey = key
    override fun deleteKey() {}
    override fun syncDirectory(directory: File) {}
    override fun writeSynced(file: File, vararg parts: ByteArray) {
      if (full) throw java.io.IOException("ENOSPC")
      written.incrementAndGet()
      super.writeSynced(file, *parts)
    }
  }

  /** Work waits here until the test lets it run, on a thread of its own. */
  private class HeldWriter : Executor {
    private val waiting = ArrayDeque<Runnable>()
    private val thread = Executors.newSingleThreadExecutor()
    override fun execute(command: Runnable) { synchronized(waiting) { waiting.addLast(command) } }
    fun run() {
      while (true) thread.submit((synchronized(waiting) { waiting.removeFirstOrNull() } ?: return)).get(5, TimeUnit.SECONDS)
    }
    /** For arranging and reading records: never the main thread. */
    fun <T> on(block: () -> T): T = thread.submit(Callable { block() }).get(5, TimeUnit.SECONDS)
    fun close() { thread.shutdownNow() }
  }

  private val context: Context = RuntimeEnvironment.getApplication()
  private val main = Handler(Looper.getMainLooper())
  private val server = MockWebServer()
  private val requests: MutableList<RecordedRequest> = Collections.synchronizedList(ArrayList())
  private val records = Records()
  private val writer = HeldWriter()
  private lateinit var store: PorticoRecordStore
  private lateinit var journal: PorticoListeningJournal
  private lateinit var controller: PorticoPlaybackController
  private lateinit var owner: PorticoListeningOwner
  private val realConnect = PorticoListeningSession.connect

  @Before fun setUp() {
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        requests.add(request)
        return MockResponse().setResponseCode(if (request.method == "DELETE") 204 else 404)
      }
    }
    server.start()
    store = PorticoRecordStore(File(temporary.newFolder(), "records"), records)
    journal = PorticoListeningJournal({ store }, writer) { answer -> main.post(answer) }
    controller = PorticoPlaybackController(context)
    owner = PorticoListeningOwner(context, controller, journal)
  }

  @After fun tearDown() {
    owner.invalidate()
    settle()
    controller.invalidate()
    idle()
    PorticoListeningSession.connect = realConnect
    writer.close()
    runCatching { server.shutdown() }
  }

  private fun idle() = Shadows.shadowOf(Looper.getMainLooper()).idle()
  /** Lets every save and every answer run. */
  private fun settle() = repeat(6) { writer.run(); idle() }

  private fun until(what: String, condition: () -> Boolean) {
    val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!condition()) {
      if (System.nanoTime() > end) throw AssertionError("never happened: $what")
      Thread.sleep(5)
      idle()
    }
  }

  private fun sent(method: String, suffix: String) = requests.toList().filter { it.method == method && it.path?.endsWith(suffix) == true }

  private val scope = mapOf("serverId" to "srv", "origin" to "o", "authority" to "local", "accountId" to "a", "profileId" to "p", "familyId" to "f", "deviceId" to "d")

  private fun handover(name: String = "owner-1", session: String = "s1") = mapOf<String, Any?>(
      "origin" to "http://127.0.0.1:${server.port}", "accessToken" to "token", "owner" to name, "principalKey" to "viewer",
      "session" to mapOf("id" to session, "revision" to "r1", "kind" to "audio", "itemId" to "i1",
          "presentation" to mapOf("generation" to 1.0, "url" to "/v1/media/song.mp3", "mode" to "direct")),
      "queueId" to "q1", "queueRevision" to "r1", "durationSeconds" to 100.0, "lastSeq" to 0.0, "leaseMs" to 60_000.0,
      "intent" to "paused", "transitions" to true, "mutationScope" to scope)

  private fun saved(): JSONObject? = writer.on {
    (store.read(PorticoRecordStore.QUEUES, "listening-v1:viewer") as? RecordRead.Value)?.let { JSONObject(String(it.bytes)) }
  }

  private class Answer { var given = false; var refusal: String? = null }
  private fun adopt(value: Map<String, Any?> = handover()): Answer = Answer().also { answer -> owner.adopt(value) { answer.given = true; answer.refusal = it } }
  private fun adopted(value: Map<String, Any?> = handover()) {
    val answer = adopt(value)
    settle()
    assertTrue(answer.given)
    assertNull(answer.refusal)
  }

  @Test fun aSessionIsAdoptedOnlyOnceItsRecordIsOnDiskAndTheMainThreadNeverWaitsForIt() {
    val answer = adopt()
    idle()
    assertFalse(answer.given)
    settle()
    assertTrue(answer.given)
    assertNull(answer.refusal)
    assertEquals("owner-1", owner.activeOwner)
    assertEquals("s1", saved()?.getString("sessionId"))
    assertFalse("a record was read or written on the main thread", Looper.getMainLooper().thread in records.threads)
  }

  @Test fun aCommitIsSentOnlyAfterItsTokenIsSaved() {
    // The app was killed while a commit was unanswered; it is sent again, saved first as before.
    writer.on {
      assertTrue(store.write(PorticoRecordStore.QUEUES, "listening-v1:viewer",
          "{\"version\":1,\"sessionId\":\"s1\",\"queueId\":\"q1\",\"commit\":{\"token\":\"next-1\",\"queueId\":\"q1\"}}".toByteArray()))
    }
    val answer = adopt()
    while (!answer.given) { writer.run(); idle() }
    assertNull(answer.refusal)
    val before = records.written.get()
    Thread.sleep(200)
    idle()
    assertTrue("the commit went before its token was saved", sent("POST", ":commit-next").isEmpty())

    writer.run()
    assertTrue(records.written.get() > before)
    assertEquals("next-1", saved()?.getJSONObject("commit")?.getString("token"))
    idle()
    until("the commit") { sent("POST", ":commit-next").isNotEmpty() }
    assertEquals("{\"token\":\"next-1\"}", sent("POST", ":commit-next").single().body.readUtf8())
  }

  @Test fun aStopIsReservedBeforeItIsSentAndSettledByItsAnswer() {
    writer.on { PorticoUserMutationStore.transact(store, "scope", JSONObject().put("scope", JSONObject(scope))) }
    adopted()
    var left = false
    owner.retire("owner-1", true) { left = true }
    assertNull("playback ends at once, whatever the storage is doing", owner.activeOwner)
    Thread.sleep(100)
    idle()
    assertFalse(left)
    assertTrue(sent("DELETE", "/s1").isEmpty())

    settle()
    assertTrue(left)
    assertEquals("pending", owner.stopDisposition?.get("state"))
    assertTrue(saved()!!.getBoolean("retired"))
    until("the stop") { sent("DELETE", "/s1").isNotEmpty() }
    val key = sent("DELETE", "/s1").single().getHeader("Idempotency-Key")
    assertEquals(owner.stopDisposition?.get("key"), key)
    until("the stop's answer") { writer.run(); owner.stopDisposition?.get("state") == "confirmed" }
    val entry = writer.on { JSONObject(PorticoUserMutationStore.transact(store, "read", JSONObject()) as String) }.getJSONArray("entries").getJSONObject(0)
    assertEquals("confirmed", entry.getString("state"))
    assertTrue(entry.getBoolean("nativeStopConsumed"))
    assertFalse(Looper.getMainLooper().thread in records.threads)
  }

  @Test fun storageThatRefusesTheRecordRefusesTheSession() {
    records.full = true
    val answer = adopt()
    settle()
    assertEquals("Listening journal could not be saved.", answer.refusal)
    assertNull(owner.activeOwner)
  }

  @Test fun aHandoverReplacedBeforeItIsSavedIsRefusedAndTheNewestStands() {
    val first = adopt(handover("owner-1", "s1"))
    val second = adopt(handover("owner-2", "s2"))
    settle()
    assertNotNull(first.refusal)
    assertNull(second.refusal)
    assertEquals("owner-2", owner.activeOwner)
    assertEquals("s2", saved()?.getString("sessionId"))

    val third = adopt(handover("owner-3", "s3"))
    owner.retire("owner-3", false)
    settle()
    assertNotNull(third.refusal)
    assertNull(owner.activeOwner)
  }

  @Test fun waitingRowsAreWrittenOnceWithTheNewestAndEveryoneIsAnsweredInOrder() {
    val before = records.written.get()
    val answers = ArrayList<String>()
    for (n in 1..3) journal.save("k", mapOf("n" to n)) { answers.add("save$n:$it") }
    journal.read("k") { answers.add("read:${(it?.get("n") as Number).toInt()}") }
    writer.run()
    idle()
    assertEquals(1, records.written.get() - before)
    assertEquals(listOf("save1:true", "save2:true", "save3:true", "read:3"), answers)
  }

  private fun askedForAfter(images: Map<String, String>): List<String> {
    requests.clear()
    val item = JSONObject(mapOf("id" to "i1", "kind" to "track", "title" to "Song", "images" to images)).toString()
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        requests.add(request)
        return if (request.path == "/v1/items/i1") MockResponse().setHeader("Content-Type", "application/json").setBody(item) else MockResponse().setResponseCode(404)
      }
    }
    adopted()
    until("the title is described") { owner.systemState()?.title == "Song" }
    return requests.toList().mapNotNull { it.path }
  }

  @Test fun theLockScreenPictureIsTheOneTheServerNamesForTheTitle() {
    askedForAfter(mapOf("cover" to "/v1/images/0123456789abcdef"))
    until("the picture is asked for") { requests.toList().any { it.path == "/v1/images/0123456789abcdef?w=800" } }
  }

  @Test fun aPictureAddressThatIsNotAStoredPictureIsNeverAskedFor() {
    val asked = askedForAfter(mapOf("poster" to "/v1/images/../admin/settings")) + run { Thread.sleep(200); idle(); requests.toList().mapNotNull { it.path } }
    assertFalse(asked.toString(), asked.any { "admin" in it || "images" in it })
  }

  @Test fun aRefusedServiceConnectionIsAskedForAgainAfterAPause() {
    var asked = 0
    PorticoListeningSession.connect = { asked++; Futures.immediateFailedFuture<MediaController>(SecurityException("rejected")) }
    PorticoListeningSession.attach(context, owner)
    try {
      adopted()
      assertEquals(1, asked)
      owner.onSystemChange?.invoke()
      idle()
      assertEquals("not asked for on every report", 1, asked)
      Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
      owner.onSystemChange?.invoke()
      idle()
      assertTrue(asked >= 2)
    } finally {
      PorticoListeningSession.detach(context, owner)
    }
  }
}
