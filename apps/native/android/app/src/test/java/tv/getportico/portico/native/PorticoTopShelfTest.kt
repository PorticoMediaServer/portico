package tv.getportico.portico.native

import android.content.ContentProvider
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.media.tv.TvContract
import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Nothing about a viewer stays on the home screen after they leave, on any channel this app ever made. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoTopShelfTest {
  /** The part of the system's TV provider the app uses: channels, their programs and Watch Next. */
  class TvProvider : ContentProvider() {
    val channels = LinkedHashMap<Long, ContentValues>()
    /** Programs by the channel they are in. */
    val programs = HashMap<Long, Int>()
    var watchNext = 0

    override fun onCreate(): Boolean = true
    override fun getType(uri: Uri): String? = null

    override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor {
      if (selection != null) throw SecurityException("Selection not allowed for $uri")
      val rows = MatrixCursor(projection!!)
      for ((id, values) in channels) rows.addRow(projection.map { if (it == TvContract.Channels._ID) id else values.get(it) })
      return rows
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri {
      val id = (channels.keys.maxOrNull() ?: 0L) + 1
      channels[id] = values!!
      return ContentUris.withAppendedId(TvContract.Channels.CONTENT_URI, id)
    }

    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?): Int {
      channels[ContentUris.parseId(uri)]?.putAll(values)
      return 1
    }

    override fun delete(uri: Uri, selection: String?, args: Array<String>?): Int {
      when {
        uri == TvContract.WatchNextPrograms.CONTENT_URI -> watchNext = 0
        uri.pathSegments.first() == "channel" -> channels.remove(ContentUris.parseId(uri))
        else -> programs.remove(uri.getQueryParameter("channel")!!.toLong())
      }
      return 1
    }

    fun channel(id: Long, owner: String, browsable: Boolean, type: String = TvContract.Channels.TYPE_PREVIEW) {
      channels[id] = ContentValues().apply {
        put(TvContract.Channels.COLUMN_TYPE, type)
        put(TvContract.Channels.COLUMN_PACKAGE_NAME, owner)
        put(TvContract.Channels.COLUMN_BROWSABLE, if (browsable) 1 else 0)
        put(TvContract.Channels.COLUMN_DISPLAY_NAME, "Because you watched")
      }
      programs[id] = 5
    }
  }

  private val context: Context = RuntimeEnvironment.getApplication()
  private val preferences = context.getSharedPreferences("portico.topshelf", Context.MODE_PRIVATE)
  private lateinit var tv: TvProvider

  @Before fun setUp() {
    tv = Robolectric.setupContentProvider(TvProvider::class.java, TvContract.AUTHORITY)
    tv.watchNext = 3
  }

  @Test fun leavingTakesTheRowsOffAndKeepsTheChannelForTheNextViewer() {
    tv.channel(7, context.packageName, browsable = true)
    preferences.edit().putLong("channel", 7).putString("owner", "first").putString("baseUrl", "https://server.example").commit()

    PorticoHomeShelf.clear(context)

    assertEquals(0, tv.watchNext)
    assertTrue("the last viewer's titles are still shown", tv.programs.isEmpty())
    assertEquals(setOf(7L), tv.channels.keys)
    assertEquals(mapOf<String, Any?>("channel" to 7L), preferences.all)
  }

  @Test fun channelsForgottenByEarlierInstallsAreFoundAndRemoved() {
    tv.channel(3, context.packageName, browsable = false)
    tv.channel(4, context.packageName, browsable = true)
    tv.channel(5, context.packageName, browsable = false)
    tv.channel(6, "another.app", browsable = true)
    preferences.edit().putLong("channel", 5).commit()

    PorticoHomeShelf.clear(context)

    assertEquals("the channel on the home screen is the one kept", setOf(4L, 6L), tv.channels.keys)
    assertEquals("another app's channel is not touched", setOf(6L), tv.programs.keys)
    assertEquals(4L, preferences.getLong("channel", -1))
  }
}
