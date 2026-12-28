package dev.agentbox.mobile

import androidx.room.Room
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class HistoryTest {
    private val id = "01991817-3dac-7000-8123-0123456789ab"
    private val runtime = "3d90a428-2ed7-4a53-8aef-b5f5489f0e63"
    private val row = Conversation("work", id, "Example", "2026-01-01", false, false, "v1")
    private val server = MockWebServer()
    private lateinit var db: ChatDatabase
    private lateinit var cache: Cache
    private lateinit var rpc: Rpc
    private lateinit var history: History

    @Before fun setup() {
        server.start()
        rpc = Rpc(server.url("/pi/"), "synthetic")
        db = Room.inMemoryDatabaseBuilder(RuntimeEnvironment.getApplication(), ChatDatabase::class.java)
            .allowMainThreadQueries().build()
        cache = db.cache()
        history = History(rpc, cache) { 100L * 86_400_000L }
    }

    @After fun teardown() {
        rpc.close()
        db.close()
        server.shutdown()
    }

    private fun respond(body: String, status: Int = 200) {
        server.enqueue(MockResponse().setResponseCode(status).setBody(body))
    }

    private fun request() = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS)).also {
        assertEquals("Bearer synthetic", it.getHeader("Authorization"))
    }

    private fun page(entry: String, before: String, after: String, older: Boolean, newer: Boolean = false) {
        respond("""{"nativeSessionId":"$id","version":"v1","before":"$before","after":"$after","hasOlder":$older,"hasNewer":$newer,
          "messages":[{"entryId":"$entry","message":{"role":"assistant","content":[{"type":"text","text":"$entry"}]}}]}""")
    }

    @Test fun catalogDeltaIsProfileScopedAndCascadesOnDeletion() = runBlocking {
        respond("""{"profile":"work","cursor":"one","reset":true,"deleted":[],"sessions":[
            {"profile":"work","id":"$id","name":"Example","modifiedAt":"2026-01-01","archived":false,"pinned":false,"version":"v1"}]}""")
        history.refresh("work")
        assertEquals("/pi/v1/sync?profile=work", request().path)
        assertEquals(listOf(row), cache.sessions("work"))
        val page = Page("0", "1", false, false, listOf(Entry("a", "user", "hi")), "v1")
        cache.applyPage("work", id, page, Direction.LATEST, 1)
        cache.applyDelta("other", Delta("two", true, listOf(row.copy(profile = "other")), emptyList()))
        cache.applyPage("other", id, page, Direction.LATEST, 1)
        respond("""{"profile":"work","cursor":"next","reset":false,"deleted":["$id"],"sessions":[]}""")
        history.refresh("work")
        assertEquals("/pi/v1/sync?profile=work&cursor=one", request().path)
        assertEquals("next", cache.cursor("work"))
        assertTrue(cache.sessions("work").isEmpty())
        assertTrue(cache.messages("work", id).isEmpty())
        assertNull(cache.window("work", id))
        assertEquals("hi", cache.messages("other", id).single().text)
        cache.applyDelta("other", Delta("reset", true, emptyList(), emptyList()))
        assertNull(cache.window("other", id))
    }

    @Test fun prependAndCatchUpPreserveIndependentCheckpoints() = runBlocking {
        cache.applyDelta("work", Delta("one", true, listOf(row), emptyList()))
        page("b", "1", "2", true)
        history.load("work", id)
        assertEquals("/pi/v1/history/$id/messages?profile=work", request().path)
        page("a", "0", "1", false, true)
        history.load("work", id, older = true)
        assertTrue(request().path!!.endsWith("&before=1"))
        page("c", "2", "3", true, true)
        page("d", "3", "4", true)
        history.load("work", id)
        assertTrue(request().path!!.endsWith("&after=2"))
        assertTrue(request().path!!.endsWith("&after=3"))
        assertEquals(listOf("a", "b", "c", "d"), cache.messages("work", id).map { it.text })
        assertEquals("0", cache.window("work", id)!!.before)
        assertEquals("4", cache.window("work", id)!!.after)
        assertFalse(cache.window("work", id)!!.hasOlder)
    }

    @Test fun matchingVersionSkipsNetworkOnlyAfterFullCatchUp() = runBlocking {
        cache.applyDelta("work", Delta("one", true, listOf(row), emptyList()))
        page("a", "0", "1", false)
        assertTrue(history.load("work", id, version = "v1"))
        assertFalse(history.load("work", id, version = "v1"))
        assertEquals(1, server.requestCount)
        page("b", "1", "2", true, true)
        respond("{}", 503)
        assertTrue(runCatching { history.load("work", id) }.isFailure)
        assertNull(cache.window("work", id)!!.syncedVersion)
        page("c", "2", "3", true)
        assertTrue(history.load("work", id, version = "v1"))
        assertEquals("3", cache.window("work", id)!!.after)
        assertFalse(history.load("work", id, version = "v1"))
    }

    @Test fun resetKeepsOldWindowUntilReplacementSucceeds() = runBlocking {
        cache.applyDelta("work", Delta("one", true, listOf(row), emptyList()))
        page("old", "0", "1", false)
        history.load("work", id)
        val conflict = """{"error":{"code":"history_reset"}}"""
        respond(conflict, 409)
        respond("{}", 503)
        assertTrue(runCatching { history.load("work", id) }.exceptionOrNull() is RpcError)
        assertEquals("old", cache.messages("work", id).single().text)
        respond(conflict, 409)
        page("changed", "start", "end", false)
        history.load("work", id)
        assertEquals("changed", cache.messages("work", id).single().text)
        assertEquals("end", cache.window("work", id)!!.after)
    }

    @Test fun evictionIsLocalAndArchiveRetentionIsShorter() = runBlocking {
        val active = row.copy(id = runtime)
        cache.applyDelta("work", Delta("one", true, listOf(row.copy(archived = true), active), emptyList()))
        val page = Page("0", "1", false, false, listOf(Entry("a", "user", "hi")), "v1")
        for (key in listOf(id, runtime)) cache.applyPage("work", key, page, Direction.LATEST, 85L * 86_400_000L)
        history.prune()
        assertNull(cache.window("work", id))
        assertNotNull(cache.window("work", runtime))
        cache.evict("work", runtime)
        assertTrue(cache.messages("work", runtime).isEmpty())
        assertEquals(2, cache.sessions("work").size)
        assertEquals(0, server.requestCount)
    }

    @Test fun localBudgetCountsUtf8AndDropsOnlyOldWindows() = runBlocking {
        cache.applyDelta("work", Delta("one", true, listOf(row, row.copy(id = runtime)), emptyList()))
        val page = Page("0", "1", false, false, listOf(Entry("a", "user", "好")), "v1")
        cache.applyPage("work", id, page, Direction.LATEST, 1L)
        cache.applyPage("work", runtime, page, Direction.LATEST, 2L)
        cache.prune(0, 0, budget = 4)
        assertNull(cache.window("work", id))
        assertEquals(3L, cache.window("work", runtime)!!.textBytes)
        assertEquals(2, cache.sessions("work").size)
        assertEquals(0, server.requestCount)
    }

    @Test fun actionsUseCorrectIdentityAndDoNotRetryWrites() = runBlocking {
        val session = Live(runtime, id, "work", "Example", "idle", 7, null)
        server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After", "0"))
        respond("{}")
        assertTrue(runCatching { rpc.prompt(session, "hello") }.exceptionOrNull() is RpcError)
        assertEquals(1, server.requestCount)
        val prompt = request()
        assertEquals("/pi/v1/sessions/$runtime/rpc", prompt.path)
        assertEquals(id, prompt.getHeader("X-Pi-Session-Id"))
        assertEquals("hello", JSONObject(prompt.body.readUtf8()).getString("message"))
        rpc.opened("work", id)
        assertEquals("/pi/v1/history/$id/open?profile=work", request().path)
        respond("", 204)
        rpc.archive("work", id)
        assertEquals("/pi/v1/history/$id?profile=work", request().path)
        respond("", 204)
        rpc.purge("work", id)
        val purge = request()
        assertEquals("DELETE", purge.method)
        assertEquals("/pi/v1/history/$id/permanent?profile=work", purge.path)
        assertEquals(id, purge.getHeader("X-Pi-Session-Id"))
    }

    @Test fun eventGapEndsSubscriptionBeforeApplyingLaterEvents() = runBlocking {
        val session = Live(runtime, id, "work", "Example", "idle", 7, null)
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(
            ": connected\n\nid: 8\nevent: pi\ndata: {\"type\":\"agent_start\"}\n\nid: 10\nevent: pi\ndata: {\"type\":\"agent_settled\"}\n\n"))
        val events = withTimeout(5000) { rpc.events(session).toList() }
        assertEquals("agent_start", events.single().getString("type"))
        assertEquals("/pi/v1/sessions/$runtime/events?after=7", request().path)
    }

    @Test fun rejectsInsecureEndpointsAndNeverFollowsRedirects() = runBlocking {
        assertTrue(runCatching { serverUrl("http://10.0.2.2:4098", debug = false) }.isFailure)
        assertTrue(runCatching { serverUrl("http://example.org", debug = true) }.isFailure)
        assertTrue(runCatching { serverUrl("https://example.org/?token=example") }.isFailure)
        assertEquals("https://example.org/pi/", serverUrl("https://example.org/pi").toString())
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", server.url("/elsewhere")))
        assertTrue(runCatching { rpc.profiles() }.exceptionOrNull() is RpcError)
        assertEquals(1, server.requestCount)
    }
}
