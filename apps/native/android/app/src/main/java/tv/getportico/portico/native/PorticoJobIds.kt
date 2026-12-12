package tv.getportico.portico.native

/**
 * App-wide [android.app.job.JobScheduler] job IDs.
 *
 * Every [android.app.job.JobService] inside the Android package shares one ID namespace; keeping
 * all IDs here prevents collisions between background downloads and the TV home shelf.
 */
internal object PorticoJobIds {
  const val DOWNLOAD = 4101
  const val HOME_SHELF = 4102

  val ALL: Map<String, Int> = linkedMapOf(
      "PorticoDownloadJob" to DOWNLOAD,
      "PorticoShelfJob" to HOME_SHELF,
  )
}
