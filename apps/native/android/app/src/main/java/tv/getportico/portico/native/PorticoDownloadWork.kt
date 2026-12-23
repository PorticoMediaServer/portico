package tv.getportico.portico.native

import java.util.concurrent.Executor
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

/** Only the newest progress waits in the bookkeeping queue, at most one drain per transfer. */
internal class PorticoDownloadProgress(private val post: (() -> Unit) -> Unit, private val publish: (Long) -> Unit) {
  private var latest = 0L
  private var queued = false

  fun offer(bytes: Long) {
    val enqueue = synchronized(this) {
      latest = bytes
      if (queued) false else { queued = true; true }
    }
    if (enqueue) post {
      val reached = synchronized(this) { queued = false; latest }
      publish(reached)
    }
  }
}

/**
 * Work on one download stays in order; unrelated downloads may run together. Work names the
 * threads it runs on, so checking or deleting a file never takes a thread that moves bytes, and
 * the order still holds across both.
 */
internal class PorticoDownloadWork(private val files: Executor) {
  private class Step(val executor: Executor, val work: () -> Unit)
  private val pending = HashMap<String, ArrayDeque<Step>>()

  fun execute(id: String, executor: Executor = files, work: () -> Unit) {
    synchronized(pending) {
      val queue = pending.getOrPut(id) { ArrayDeque() }
      val step = Step(executor, work)
      queue.addLast(step)
      if (queue.size == 1) dispatch(id, step)
    }
  }

  private fun dispatch(id: String, step: Step) {
    step.executor.execute {
      try { step.work() } finally {
        synchronized(pending) {
          val queue = checkNotNull(pending[id])
          queue.removeFirst()
          if (queue.isEmpty()) pending.remove(id) else dispatch(id, queue.first())
        }
      }
    }
  }
}

/**
 * When a transfer that lost its connection is tried again. The wait is kept by a clock rather
 * than by the transfer's thread, so a download with nothing to do leaves its thread to one that
 * can run. A usable network ends the wait at once and starts the count again: the earlier
 * failures belong to a connection that is gone.
 *
 * Every call is made on the bookkeeping thread; the clock comes back to it through `post`.
 */
internal class PorticoDownloadRetry(
    private val waits: LongArray,
    private val clock: ScheduledExecutorService,
    private val post: (() -> Unit) -> Unit,
    private val attempt: () -> Unit) {
  private var used = 0
  private var due: ScheduledFuture<*>? = null
  private var turn = 0

  val waiting: Boolean get() = due != null

  /** False once every wait has been used: the failure is then final. */
  fun later(): Boolean {
    if (used >= waits.size) return false
    // A clock already on its way here when the wait was cut short must not end a later wait.
    val scheduled = ++turn
    due = clock.schedule({ post { if (turn == scheduled) run() } }, waits[used++], TimeUnit.MILLISECONDS)
    return true
  }

  fun networkReturned() {
    if (!waiting) return
    used = 0
    run()
  }

  fun cancel() {
    turn++
    due?.cancel(false)
    due = null
  }

  private fun run() {
    if (!waiting) return
    cancel()
    attempt()
  }
}

/** The bytes' identity stays beside them, independent of queued requests in the manifest. */
internal fun prepareDownloadPartial(directory: File, digest: String): Boolean = try {
  val part = File(directory, "partial.part")
  val identity = File(directory, "partial.sha256")
  val held = if (identity.isFile && identity.length() == 64L) identity.readText() else ""
  if (held != digest && part.exists() && !part.delete()) false
  else {
    val pending = File(directory, "partial.sha256.tmp")
    FileOutputStream(pending).use { it.write(digest.toByteArray(Charsets.US_ASCII)); it.fd.sync() }
    pending.renameTo(identity)
  }
} catch (_: Exception) { false }

/** A crash can leave the verified final file ahead of its ready manifest commit. It is
 * adopted only after checking both its complete size and digest on the file worker. */
internal fun verifiedDownloadFile(file: File, bytes: Long, digest: String, cancelled: () -> Boolean): Boolean =
    file.isFile && file.length() == bytes && downloadFileDigest(file, cancelled) == digest && !cancelled()

internal enum class DownloadStart { ADOPT, WAIT_FOR_WIFI, TRANSFER }

/** Only a transfer needs network admission. A verified local file can be adopted offline. */
internal fun downloadStart(verified: Boolean, cellularAllowed: Boolean, onCellular: () -> Boolean): DownloadStart =
    if (verified) DownloadStart.ADOPT
    else if (!cellularAllowed && onCellular()) DownloadStart.WAIT_FOR_WIFI
    else DownloadStart.TRANSFER

internal fun downloadFileDigest(file: File, cancelled: () -> Boolean): String = try {
  val digest = MessageDigest.getInstance("SHA-256")
  file.inputStream().use { input ->
    val buffer = ByteArray(1 shl 20)
    while (true) {
      if (cancelled()) return ""
      val read = input.read(buffer)
      if (read == -1) break
      digest.update(buffer, 0, read)
    }
  }
  val hex = "0123456789abcdef"
  StringBuilder(64).also { out -> for (byte in digest.digest()) { val value = byte.toInt() and 255; out.append(hex[value ushr 4]); out.append(hex[value and 15]) } }.toString()
} catch (_: Exception) { "" }
