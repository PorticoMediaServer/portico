package tv.getportico.portico.native

import java.io.File
import java.io.IOException
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Verifies PorticoServerTrust fails closed on transient RecordRead.Unreadable without wiping pinned certs (A7 P1-9). */
class PorticoServerTrustUnreadableTest {
  @get:Rule val temporary = TemporaryFolder()

  private class FakeEnvironment : PorticoRecordStore.Environment() {
    override val apiLevel: Int = 31
    var key: SecretKey = SecretKeySpec(ByteArray(32) { (it + 7).toByte() }, "AES")
    var readFailure: Exception? = null

    override fun readKey(): SecretKey? {
      readFailure?.let { throw it }
      return key
    }

    override fun createKey(): SecretKey = key
    override fun deleteKey() {}
    override fun syncDirectory(directory: File) {}
  }

  private fun field(name: String) = PorticoServerTrust::class.java.getDeclaredField(name).apply { isAccessible = true }

  @Suppress("UNCHECKED_CAST")
  private fun pinsMap(): MutableMap<String, PorticoServerTrust.Pin> = field("pins").get(PorticoServerTrust) as MutableMap<String, PorticoServerTrust.Pin>

  @Suppress("UNCHECKED_CAST")
  private fun refusedMap(): MutableMap<String, String> = field("refused").get(PorticoServerTrust) as MutableMap<String, String>

  private var previousStore: PorticoRecordStore? = null
  private var previousLoaded: Boolean = false
  private lateinit var previousPins: Map<String, PorticoServerTrust.Pin>
  private lateinit var previousRefused: Map<String, String>

  @Before fun saveState() {
    previousStore = field("store").get(PorticoServerTrust) as PorticoRecordStore?
    previousLoaded = field("loaded").getBoolean(PorticoServerTrust)
    previousPins = pinsMap().toMap()
    previousRefused = refusedMap().toMap()
  }

  @After fun restoreState() {
    field("store").set(PorticoServerTrust, previousStore)
    field("loaded").setBoolean(PorticoServerTrust, previousLoaded)
    pinsMap().apply { clear(); putAll(previousPins) }
    refusedMap().apply { clear(); putAll(previousRefused) }
  }

  @Test fun transientUnreadableStoreNeverMarksLoadedOrOverwritesExistingPins() {
    val env = FakeEnvironment()
    val root = File(temporary.newFolder(), "records")
    val store = PorticoRecordStore(root, env)

    val s1 = "https://server-one.example:8443"
    val s2 = "https://server-two.example:8443"
    val s3 = "https://server-three.example:8443"
    val fp1 = "A".repeat(43)
    val fp2 = "B".repeat(43)
    val fp3 = "C".repeat(43)
    val id1 = "srv_" + "1".repeat(43)
    val id2 = "srv_" + "2".repeat(43)
    val id3 = "srv_" + "3".repeat(43)

    // Seed S1 and S2 onto disk.
    field("store").set(PorticoServerTrust, store)
    field("loaded").setBoolean(PorticoServerTrust, false)
    pinsMap().clear()
    refusedMap().clear()
    assertTrue(PorticoServerTrust.pin(s1, fp1, id1))
    assertTrue(PorticoServerTrust.pin(s2, fp2, id2))
    assertEquals(PorticoServerTrust.Pin(fp1, id1), PorticoServerTrust.pinned(s1))
    assertEquals(PorticoServerTrust.Pin(fp2, id2), PorticoServerTrust.pinned(s2))

    // Simulate cold relaunch with a transient Keystore failure causing RecordRead.Unreadable.
    val reopened = PorticoRecordStore(root, env)
    field("store").set(PorticoServerTrust, reopened)
    field("loaded").setBoolean(PorticoServerTrust, false)
    pinsMap().clear()
    env.readFailure = IOException("transient keystore binder error")

    assertNull(PorticoServerTrust.pinned(s1))
    assertFalse("Unreadable store must not set loaded=true", field("loaded").getBoolean(PorticoServerTrust))

    // Every mutator must fail closed and refuse to overwrite certificates-v1 on disk.
    assertFalse(PorticoServerTrust.pin(s3, fp3, id3))
    PorticoServerTrust.forget(s1)
    assertFalse(PorticoServerTrust.forgetCaptured(s1, fp1, id1))
    assertFalse(PorticoServerTrust.forgetServer(id1, listOf(s1)))
    assertFalse("loaded must remain false while store is unreadable", field("loaded").getBoolean(PorticoServerTrust))

    // Once the transient Keystore error clears, all previously pinned certs recover intact.
    env.readFailure = null
    assertEquals(PorticoServerTrust.Pin(fp1, id1), PorticoServerTrust.pinned(s1))
    assertEquals(PorticoServerTrust.Pin(fp2, id2), PorticoServerTrust.pinned(s2))
    assertNull(PorticoServerTrust.pinned(s3))
    assertTrue(field("loaded").getBoolean(PorticoServerTrust))

    // Subsequent pins now persist alongside S1 and S2 without losing them.
    assertTrue(PorticoServerTrust.pin(s3, fp3, id3))
    assertEquals(3, PorticoServerTrust.all().size)
    assertEquals(PorticoServerTrust.Pin(fp1, id1), PorticoServerTrust.pinned(s1))
    assertEquals(PorticoServerTrust.Pin(fp2, id2), PorticoServerTrust.pinned(s2))
    assertEquals(PorticoServerTrust.Pin(fp3, id3), PorticoServerTrust.pinned(s3))
  }
}
