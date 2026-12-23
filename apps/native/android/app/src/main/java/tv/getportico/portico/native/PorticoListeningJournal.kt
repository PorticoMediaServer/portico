package tv.getportico.portico.native

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * Everything the listening owner saves, on one thread of its own. A sealed record costs a
 * Keystore operation, a synced write and a read back, and the store of pending changes can be
 * several megabytes: on the main thread either would be felt in every pause, seek and track
 * change. One thread keeps what was asked first ahead of what was asked later, so a caller that
 * must not act until its state is safe acts in the answer.
 *
 * Answers arrive through [reply], in the order the work was asked for.
 */
internal class PorticoListeningJournal(
    private val records: () -> PorticoRecordStore,
    private val writer: Executor,
    private val reply: (() -> Unit) -> Unit) {

  private class Pending(var row: Map<String, Any?>) { val waiting = ArrayList<(Boolean) -> Unit>() }
  private val pending = HashMap<String, Pending>()

  /**
   * Saves [row], which must not change afterwards. Only the newest row of a [key] is worth
   * writing, so one that has not started is replaced; everyone waiting is answered once a row at
   * least as new as theirs is on disk.
   */
  fun save(key: String, row: Map<String, Any?>, done: (Boolean) -> Unit = {}) {
    val waitingAlready = synchronized(pending) {
      val held = pending[key]
      val next = held?.also { it.row = row } ?: Pending(row).also { pending[key] = it }
      next.waiting.add(done)
      held != null
    }
    if (waitingAlready) return
    writer.execute {
      val taken = synchronized(pending) { checkNotNull(pending.remove(key)) }
      val saved = try {
        records().write(PorticoRecordStore.QUEUES, key, PorticoListeningOwner.json(taken.row).toByteArray(Charsets.UTF_8))
      } catch (_: Exception) { false }
      reply { taken.waiting.forEach { it(saved) } }
    }
  }

  /** The saved row, or null when there is none that can be read. */
  fun read(key: String, done: (Map<String, Any?>?) -> Unit) = run({ store ->
    val value = store.read(PorticoRecordStore.QUEUES, key) as? RecordRead.Value
    @Suppress("UNCHECKED_CAST") value?.let { PorticoListeningOwner.parse(it.bytes) as? Map<String, Any?> }
  }) { done(it.getOrNull()) }

  /** Any other work on the records, after everything asked for before it. */
  fun <T> run(work: (PorticoRecordStore) -> T, done: (Result<T>) -> Unit) {
    writer.execute {
      val result = try { Result.success(work(records())) } catch (error: Exception) { Result.failure(error) }
      reply { done(result) }
    }
  }

  companion object {
    // One thread for the process: an owner that has been closed still finishes what it asked for
    // before the next owner reads the same records.
    private val thread by lazy { Executors.newSingleThreadExecutor { Thread(it, "portico-listening-journal") } }

    fun open(context: Context): PorticoListeningJournal {
      val main = Handler(Looper.getMainLooper())
      return PorticoListeningJournal({ PorticoRecordStore.get(context) }, thread) { answer -> main.post(answer) }
    }
  }
}
