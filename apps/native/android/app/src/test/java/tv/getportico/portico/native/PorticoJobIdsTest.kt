package tv.getportico.portico.native

import org.junit.Assert.*
import org.junit.Test

/** Ensures every Android JobScheduler service in the package owns a unique job ID; two services sharing one would cancel each other's jobs. */
class PorticoJobIdsTest {
  @Test fun backgroundDownloadAndHomeShelfHaveDistinctJobIds() {
    assertNotEquals(
        "PorticoDownloadJob and PorticoShelfJob must not share a JobScheduler ID",
        PorticoDownloadJob.JOB,
        PorticoHomeShelf.JOB,
    )
    assertEquals(PorticoJobIds.DOWNLOAD, PorticoDownloadJob.JOB)
    assertEquals(PorticoJobIds.HOME_SHELF, PorticoHomeShelf.JOB)
  }

  @Test fun allRegisteredJobIdsArePositiveAndUnique() {
    val entries = PorticoJobIds.ALL
    assertTrue(entries.size >= 2)
    for ((name, id) in entries) {
      assertTrue("$name job ID must be positive", id > 0)
    }
    assertEquals(
        "Duplicate JobScheduler ID detected in PorticoJobIds.ALL: $entries",
        entries.size,
        entries.values.toSet().size,
    )
  }
}
