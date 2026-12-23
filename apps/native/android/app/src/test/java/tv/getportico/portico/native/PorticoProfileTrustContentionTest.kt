package tv.getportico.portico.native

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Verifies PBKDF2 key derivation in PorticoProfileTrust runs off PorticoRecordStore's global lock, so a slow derivation never blocks other record reads. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoProfileTrustContentionTest {
  @get:Rule val temporary = TemporaryFolder()

  private class FakeEnvironment : PorticoRecordStore.Environment() {
    override val apiLevel: Int = 31
    private val key: SecretKey = SecretKeySpec(ByteArray(32) { (it + 19).toByte() }, "AES")

    override fun readKey(): SecretKey = key
    override fun createKey(): SecretKey = key
    override fun deleteKey() {}
    override fun syncDirectory(directory: File) {}
  }

  private fun scopeFor(installation: String): String =
      JSONArray(listOf("portico-profile-trust-v1", "local", "acc_1", "srv_1", "prof_1", installation)).toString()

  private fun metadataFor(installation: String, pinRequired: Boolean = true): String =
      JSONObject()
          .put("authority", "local")
          .put("accountId", "acc_1")
          .put("serverId", "srv_1")
          .put("profileId", "prof_1")
          .put("installationId", installation)
          .put("profileName", "Justin")
          .put("serverName", "Living Room")
          .put("serverUrl", "https://server.example")
          .put("pinRequired", pinRequired)
          .put("expiresAtMs", System.currentTimeMillis() + 86_400_000L)
          .toString()

  @Test fun queueReadsAndWritesNeverBlockWhileProfileTrustDerivesPbkdf2Keys() {
    val store = PorticoRecordStore(File(temporary.newFolder(), "records"), FakeEnvironment())
    val pbkdf2Entered = AtomicReference(CountDownLatch(1))
    val allowFinish = AtomicReference(CountDownLatch(1))
    val observedIterations = AtomicReference<Int>()

    val trust = PorticoProfileTrust(store) { material, salt, iterations ->
      observedIterations.set(iterations)
      pbkdf2Entered.get().countDown()
      assertTrue("Test harness did not release PBKDF2 gate", allowFinish.get().await(5, TimeUnit.SECONDS))
      // Use a small round count in the test stub after asserting the production 200,000 iteration count was requested.
      PorticoProfileTrust.defaultPbkdf2(material, salt, 64)
    }

    val installation = checkNotNull(store.transaction { trust.installation() })
    val scope = scopeFor(installation)
    val metadata = metadataFor(installation, pinRequired = true)
    val payload = JSONObject().put("token", "secret-session").toString()

    // 1. saveRecord must not hold PorticoRecordStore's lock during PBKDF2.
    val saveOutcome = AtomicReference<PorticoProfileTrust.Result<Boolean>>()
    val saveThread = Thread { saveOutcome.set(trust.saveRecord(scope, metadata, payload, "1234")) }
    saveThread.start()
    assertTrue(pbkdf2Entered.get().await(5, TimeUnit.SECONDS))
    assertEquals(200_000, observedIterations.get())

    // While saveRecord is blocked inside PBKDF2, unrelated QUEUES operations must proceed immediately.
    val journalBytes = "{\"version\":1,\"sessionId\":\"s1\"}".toByteArray(Charsets.UTF_8)
    assertTrue(store.write(PorticoRecordStore.QUEUES, "listening-v1:p1", journalBytes))
    val readBack = store.read(PorticoRecordStore.QUEUES, "listening-v1:p1")
    assertTrue(readBack is RecordRead.Value && readBack.bytes.contentEquals(journalBytes))
    val mutationState = PorticoUserMutationStore.transact(store, "read", JSONObject()) as String
    assertTrue(mutationState.contains("\"entries\":[]"))

    allowFinish.get().countDown()
    saveThread.join(5_000)
    assertTrue(saveOutcome.get() is PorticoProfileTrust.Result.Ok)

    // 2. unlockRecord must durably charge the attempt BEFORE releasing the store lock for PBKDF2.
    pbkdf2Entered.set(CountDownLatch(1))
    allowFinish.set(CountDownLatch(1))
    val unlockOutcome = AtomicReference<PorticoProfileTrust.Result<String>>()
    val unlockThread = Thread { unlockOutcome.set(trust.unlockRecord(scope, "1234")) }
    unlockThread.start()
    assertTrue(pbkdf2Entered.get().await(5, TimeUnit.SECONDS))

    // Store lock is free during unlock PBKDF2 AND the attempt was already persisted.
    assertTrue(store.write(PorticoRecordStore.QUEUES, "listening-v1:p1", "{\"version\":1,\"seq\":2}".toByteArray(Charsets.UTF_8)))
    val key = checkNotNull(trust.recordKey(scope))
    val midRecord = PorticoProfileTrust.parse((store.read(PorticoRecordStore.PROFILE_TRUST, key) as RecordRead.Value).bytes) as JSONObject
    assertEquals("Attempt must be durably charged before PBKDF2", 1, midRecord.getInt("attempts"))
    assertTrue(midRecord.getDouble("lockedUntil") > 0.0)

    allowFinish.get().countDown()
    unlockThread.join(5_000)
    val ok = unlockOutcome.get() as PorticoProfileTrust.Result.Ok
    assertEquals(payload, ok.value)

    // After a valid unlock, attempts and lockedUntil reset to 0.
    val cleared = PorticoProfileTrust.parse((store.read(PorticoRecordStore.PROFILE_TRUST, key) as RecordRead.Value).bytes) as JSONObject
    assertEquals(0, cleared.getInt("attempts"))
    assertEquals(0.0, cleared.getDouble("lockedUntil"), 0.0)

    // 3. A wrong PIN leaves the charged attempt durably persisted.
    pbkdf2Entered.set(CountDownLatch(1))
    allowFinish.set(CountDownLatch(0))
    val wrong = trust.unlockRecord(scope, "9999")
    assertTrue(wrong is PorticoProfileTrust.Result.Error && wrong.code == "profile_pin_required")
    val afterWrong = PorticoProfileTrust.parse((store.read(PorticoRecordStore.PROFILE_TRUST, key) as RecordRead.Value).bytes) as JSONObject
    assertEquals(1, afterWrong.getInt("attempts"))
    assertTrue(afterWrong.getDouble("lockedUntil") > 0.0)
  }
}
