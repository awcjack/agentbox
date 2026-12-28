package dev.agentbox.mobile

import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject

class RpcError(val status: Int, val code: String) : IOException()

fun serverUrl(input: String, debug: Boolean = BuildConfig.DEBUG): HttpUrl {
    val url = input.trim().toHttpUrl()
    require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
    require(url.isHttps || (debug && url.host in setOf("localhost", "127.0.0.1", "10.0.2.2")))
    return url.newBuilder().encodedPath(url.encodedPath.trimEnd('/') + "/").build()
}

private fun JSONArray.objects() = List(length()) { getJSONObject(it) }
private fun JSONArray.strings() = List(length()) { getString(it) }
private fun nativeId(id: String) = id.also { require(UUID.fromString(it).toString().equals(it, ignoreCase = true)) }

// Keep the mobile cache text-only. Do not put base64 attachments or complete
// large tool results into a single Android SQLite cursor window.
internal fun displayText(message: JSONObject): String {
    val content = message.opt("content")
    val text = when (content) {
        is String -> content
        is JSONArray -> (0 until content.length()).mapNotNull { index ->
            val block = content.optJSONObject(index) ?: return@mapNotNull null
            when (block.optString("type")) {
                "text" -> block.optString("text")
                "image" -> "[Image]"
                "toolCall" -> "Using ${block.optString("name", "tool")}"
                else -> null
            }
        }.joinToString("\n")
        else -> message.optString("output")
    }.ifBlank { message.optString("errorMessage", "[No text]") }
    val limit = if (message.optString("role") == "toolResult") 4096 else 32768
    return if (text.length > limit) text.take(limit) + "\n[Preview truncated]" else text
}

data class Question(val id: String, val method: String, val title: String, val message: String, val options: List<String>)
data class Live(val runtimeId: String, val id: String, val profile: String, val name: String,
                val activity: String, val latest: Long, val question: Question?)

private fun live(row: JSONObject): Live {
    val question = row.optJSONArray("pendingUi")?.optJSONObject(0)?.let {
        Question(it.getString("id"), it.getString("method"), it.optString("title"),
            it.optString("message"), it.optJSONArray("options")?.strings().orEmpty())
    }
    return Live(nativeId(row.getString("id")), nativeId(row.getString("nativeSessionId")),
        row.getString("profile"), row.optString("name", "New conversation"),
        row.getString("activity"), row.getLong("latestEventId"), question)
}

private class OnceBody(private val json: String) : RequestBody() {
    override fun contentType() = "application/json; charset=utf-8".toMediaType()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) { sink.writeUtf8(json) }
}

class Rpc(private val server: HttpUrl, private val token: String) {
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).readTimeout(50, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS).build()
    private val streams = EventSources.createFactory(http.newBuilder().callTimeout(0, TimeUnit.SECONDS).build())

    init { require(token.isNotBlank() && token.all { it.code in 33..126 }) }

    private fun request(path: String, profile: String? = null, query: Pair<String, String>? = null,
                        native: String? = null): Request.Builder {
        val url = server.newBuilder().addPathSegments("v1/$path")
        if (profile != null) url.addQueryParameter("profile", profile)
        if (query != null) url.addQueryParameter(query.first, query.second)
        return Request.Builder().url(url.build()).header("Authorization", "Bearer $token").apply {
            if (native != null) header("X-Pi-Session-Id", nativeId(native))
        }
    }

    private suspend fun execute(builder: Request.Builder): JSONObject = suspendCancellableCoroutine { continuation ->
        val call = http.newCall(builder.build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
            override fun onResponse(call: Call, response: Response) {
                try {
                    val json = response.use {
                        val text = it.body?.string().orEmpty()
                        if (!it.isSuccessful) {
                            val code = runCatching { JSONObject(text).getJSONObject("error").getString("code") }.getOrDefault("http_error")
                            throw RpcError(it.code, code)
                        }
                        if (it.code == 204) JSONObject() else JSONObject(text)
                    }
                    if (!json.optBoolean("success", true)) throw RpcError(200, "rpc_error")
                    continuation.resume(json)
                } catch (e: Exception) { continuation.resumeWithException(e) }
            }
        })
    }

    suspend fun profiles(): List<String> = execute(request("profiles")).getJSONArray("profiles").strings()
    suspend fun running(): List<Live> = execute(request("sessions")).getJSONArray("sessions").objects()
        .filter { it.getString("status") == "running" }.map(::live)

    suspend fun sync(profile: String, cursor: String?): Delta = withContext(Dispatchers.Default) {
        val result = execute(request("sync", profile, cursor?.let { "cursor" to it }))
        require(result.getString("profile") == profile)
        Delta(result.getString("cursor"), result.getBoolean("reset"), result.getJSONArray("sessions").objects().map {
            Conversation(it.getString("profile"), nativeId(it.getString("id")), it.getString("name"),
                it.getString("modifiedAt"), it.getBoolean("archived"), it.getBoolean("pinned"), it.getString("version"))
        }, result.getJSONArray("deleted").strings().map(::nativeId))
    }

    suspend fun messages(profile: String, id: String, cursor: Pair<String, String>?): Page = withContext(Dispatchers.Default) {
        val result = execute(request("history/${nativeId(id)}/messages", profile, cursor))
        require(result.getString("nativeSessionId") == id)
        Page(result.getString("before"), result.getString("after"), result.getBoolean("hasOlder"),
            result.getBoolean("hasNewer"), result.getJSONArray("messages").objects().map {
                val message = it.getJSONObject("message")
                Entry(it.getString("entryId"), message.getString("role"), displayText(message))
            }, result.getString("version"))
    }

    suspend fun opened(profile: String, id: String) {
        execute(request("history/${nativeId(id)}/open", profile).post(OnceBody("")))
    }
    suspend fun pin(profile: String, id: String, pinned: Boolean) {
        execute(request("history/${nativeId(id)}/pin", profile).post(OnceBody(JSONObject().put("pinned", pinned).toString())))
    }
    suspend fun archive(profile: String, id: String) {
        // Never silently stop a process. The saved-history route rejects active sessions.
        execute(request("history/${nativeId(id)}", profile).delete(OnceBody("")))
    }
    suspend fun purge(profile: String, id: String) {
        execute(request("history/${nativeId(id)}/permanent", profile, native = id).delete(OnceBody("")))
    }
    suspend fun start(profile: String, resume: String? = null): Live {
        val body = JSONObject().put("profile", profile)
        if (resume != null) body.put("resume", nativeId(resume))
        val result = live(execute(request("sessions").post(OnceBody(body.toString()))).getJSONObject("session"))
        require(result.profile == profile && (resume == null || result.id == resume))
        return result
    }
    suspend fun prompt(session: Live, text: String) {
        val body = JSONObject().put("type", "prompt").put("message", text)
            .put("id", "prompt-" + UUID.randomUUID().toString().replace("-", ""))
        send(session, "rpc", body)
    }
    suspend fun abort(session: Live) = send(session, "rpc", JSONObject().put("type", "abort"))
    suspend fun answer(session: Live, question: Question, value: String?) {
        val body = JSONObject().put("id", question.id)
        when {
            value == null -> body.put("cancelled", true)
            question.method == "confirm" -> body.put("confirmed", value.toBooleanStrict())
            else -> body.put("value", value)
        }
        send(session, "ui", body)
    }
    private suspend fun send(session: Live, action: String, body: JSONObject) {
        execute(request("sessions/${nativeId(session.runtimeId)}/$action", native = session.id).post(OnceBody(body.toString())))
    }

    fun events(session: Live): Flow<JSONObject> = callbackFlow {
        var cursor = session.latest
        val source = streams.newEventSource(request("sessions/${nativeId(session.runtimeId)}/events",
            query = "after" to cursor.toString()).build(), object : EventSourceListener() {
            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                // Reconcile from persisted history after replay eviction or a slow consumer.
                if (type != "pi" || id?.toLongOrNull() != cursor + 1) { close(); return }
                cursor++
                val event = runCatching { JSONObject(data) }.getOrNull()
                if (event == null || !trySend(event).isSuccess) close()
            }
            override fun onClosed(eventSource: EventSource) { close() }
            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                close(response?.let { RpcError(it.code, "stream_error") } ?: IOException())
            }
        })
        awaitClose { source.cancel() }
    }

    fun close() {
        http.dispatcher.cancelAll()
        http.connectionPool.evictAll()
    }
}
