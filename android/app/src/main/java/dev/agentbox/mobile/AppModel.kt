package dev.agentbox.mobile

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.room.Room
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal data class Screen(
    val restoring: Boolean = true,
    val server: String? = null,
    val projects: List<String> = emptyList(),
    val profile: String = "",
    val sessions: List<Conversation> = emptyList(),
    val running: List<Live> = emptyList(),
    val selected: String? = null,
    val messages: List<CachedMessage> = emptyList(),
    val hasOlder: Boolean = false,
    val busy: Boolean = false,
    val writing: Boolean = false,
    val online: Boolean = false,
    val error: String? = null,
) {
    val conversation get() = sessions.firstOrNull { it.id == selected }
    val live get() = running.firstOrNull { it.id == selected && it.profile == profile }
}

enum class Action { PIN, ARCHIVE, DELETE, EVICT }

class AppModel(application: Application) : AndroidViewModel(application) {
    internal var screen by mutableStateOf(Screen())
        private set
    var draft by mutableStateOf("")
    var partial by mutableStateOf("")
        private set
    private val accounts = AccountStore(application)
    private val db = Room.databaseBuilder(application, ChatDatabase::class.java, "conversations.db").build()
    private val cache = db.cache()
    private lateinit var rpc: Rpc
    private val history get() = History(rpc, cache)
    private var operation: Job? = null
    private var scheduled: Job? = null

    init {
        task {
            val account = withContext(Dispatchers.IO) { accounts.load() } ?: return@task
            rpc = Rpc(serverUrl(account.url), account.token)
            val profiles = cache.projects()
            val name = profiles.firstOrNull().orEmpty()
            screen = screen.copy(server = account.url, restoring = false, projects = profiles, profile = name,
                sessions = cache.sessions(name))
            reload(discover = true)
        }
    }

    // One foreground operation owns the selected profile and its cursors. A
    // navigation may cancel a read, never a mutation with an uncertain outcome.
    private fun task(write: Boolean = false, block: suspend () -> Unit) {
        if (screen.writing) return
        operation?.cancel()
        screen = screen.copy(busy = true, writing = write, error = null)
        operation = viewModelScope.launch {
            try { block() }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                if (!currentCoroutineContext().isActive) return@launch
                if (e is RpcError && e.status == 401 && screen.server != null) clearAccount()
                val message = when {
                    e is RpcError && e.status == 401 -> "Sign in again. The server rejected these credentials."
                    e is RpcError && e.status == 403 -> "This account or project does not allow that action."
                    e is RpcError && e.status == 404 -> "Not found. Refresh sessions or check the Pi RPC server version."
                    e is RpcError && e.status == 413 -> "A message or history exceeds the server limit."
                    e is RpcError && e.status == 409 -> "This session changed or is in use. Refresh and check its status."
                    e is RpcError -> "Server request failed (${e.status})."
                    e is IllegalArgumentException && screen.server == null -> "Check the HTTPS server address and token."
                    e is IOException -> "Could not connect. Check the address, network and TLS certificate."
                    else -> "Unable to load the requested data. Check the server and local storage."
                }
                val ambiguous = write && e is IOException && (e !is RpcError || e.status >= 500)
                screen = screen.copy(online = screen.online && e !is IOException,
                    error = if (ambiguous) "$message Check the result before retrying. Nothing was resent." else message)
            } finally {
                if (currentCoroutineContext().isActive) screen = screen.copy(restoring = false, busy = false, writing = false)
            }
        }
    }

    fun login(address: String, token: String) = task(write = true) {
        val server = serverUrl(address)
        val account = Account(server.toString(), token.trim())
        val client = Rpc(server, account.token)
        try {
            val names = client.profiles()
            require(names.isNotEmpty())
            // A login never inherits rows from a previous or invalidated key.
            withContext(Dispatchers.IO) { db.clearAllTables() }
            cache.replaceProjects(names)
            withContext(Dispatchers.IO) { accounts.save(account) }
            rpc = client
            screen = screen.copy(server = account.url, projects = names, profile = names.first())
        } catch (e: Exception) { client.close(); throw e }
        reload()
    }

    fun logout() = task(write = true) { clearAccount() }

    private suspend fun clearAccount() {
        scheduled?.cancel()
        rpc.close()
        draft = ""; partial = ""
        screen = Screen(restoring = false, busy = true, writing = true)
        withContext(Dispatchers.IO) {
            try { accounts.clear() } finally { db.clearAllTables() }
        }
    }

    fun refresh() = task { reload(discover = screen.selected == null) }

    private suspend fun reload(discover: Boolean = false) {
        if (discover) {
            history.prune()
            val names = rpc.profiles()
            cache.replaceProjects(names)
            val profile = screen.profile.takeIf { it in names } ?: names.firstOrNull().orEmpty()
            screen = screen.copy(projects = names, profile = profile, sessions = cache.sessions(profile))
        }
        val name = screen.profile
        if (name.isEmpty()) return
        // Capture live cursors before reading persisted data. Subsequent SSE
        // replay bridges the race without ever using event IDs as page cursors.
        val running = rpc.running().filter { it.profile == name }
        history.refresh(name)
        val saved = cache.sessions(name)
        val missing = running.filter { live -> saved.none { it.id == live.id } }.map { it.placeholder() }
        screen = screen.copy(online = true, running = running, sessions = missing + saved)
        val id = screen.selected ?: return
        if (screen.conversation == null) { leaveConversation(); return }
        val savedRow = saved.firstOrNull { it.id == id }
        if (savedRow != null && history.load(name, id, version = savedRow.version)) showCached(id)
        if (screen.live?.activity != "running") partial = ""
    }

    private fun Live.placeholder() = Conversation(profile, id, name, "", archived = false, pinned = false, version = "")

    fun selectProject(name: String) = task {
        screen = screen.copy(profile = name, sessions = emptyList(), running = emptyList(), online = false)
        screen = screen.copy(sessions = cache.sessions(name))
        reload()
    }

    private suspend fun showCached(id: String) {
        val name = screen.profile
        val messages = cache.messages(name, id)
        val older = cache.window(name, id)?.hasOlder == true
        screen = screen.copy(messages = messages, hasOlder = older)
    }

    fun open(id: String) = task {
        val name = screen.profile
        screen = screen.copy(selected = id, messages = emptyList(), hasOlder = false)
        showCached(id)
        cache.touch(name, id, System.currentTimeMillis())
        try { rpc.opened(name, id) }
        catch (e: RpcError) { if (e.status != 403 && e.status != 404) throw e }
        reload()
    }

    fun older() = task {
        val id = screen.selected ?: return@task
        history.load(screen.profile, id, older = true)
        showCached(id)
    }

    private fun leaveConversation() {
        scheduled?.cancel()
        draft = ""; partial = ""
        screen = screen.copy(selected = null, messages = emptyList(), hasOlder = false)
    }

    fun back() = task { leaveConversation(); reload() }

    fun create() = task(write = true) {
        val live = rpc.start(screen.profile)
        screen = screen.copy(selected = live.id, sessions = listOf(live.placeholder()) + screen.sessions,
            running = screen.running + live, messages = emptyList(), hasOlder = false)
    }

    fun send() = task(write = true) {
        val text = draft.trim()
        val id = screen.selected ?: return@task
        if (text.isEmpty()) return@task
        val live = screen.live ?: rpc.start(screen.profile, id).also {
            screen = screen.copy(running = screen.running + it)
        }
        rpc.prompt(live, text)
        draft = ""
        scheduleRefresh()
    }

    fun stop() = task(write = true) {
        rpc.abort(requireNotNull(screen.live))
        scheduleRefresh()
    }

    fun answer(question: Question, value: String?) = task(write = true) {
        val live = requireNotNull(screen.live)
        require(live.question == question)
        rpc.answer(live, question, value)
        scheduleRefresh()
    }

    fun act(session: Conversation, action: Action) = task(write = true) {
        require(session.profile == screen.profile)
        val profile = session.profile
        val id = session.id
        when (action) {
            Action.PIN -> rpc.pin(profile, id, !session.pinned)
            Action.ARCHIVE -> rpc.archive(profile, id)
            Action.DELETE -> {
                require(session.archived && !session.pinned)
                rpc.purge(profile, id)
                cache.remove(profile, id)
                screen = screen.copy(sessions = screen.sessions.filterNot { it.id == id })
            }
            Action.EVICT -> { cache.evict(profile, id); return@task }
        }
        reload()
    }

    private fun scheduleRefresh() {
        if (scheduled?.isActive == true) return
        scheduled = viewModelScope.launch {
            delay(300)
            operation?.join()
            if (screen.selected != null && !screen.busy) refresh()
        }
    }

    // The activity runs this only while the selected chat is visible. The
    // stream is transient: committed messages always come from the page API.
    suspend fun watch(runtimeId: String) {
        while (currentCoroutineContext().isActive) {
            val session = screen.live?.takeIf { it.runtimeId == runtimeId } ?: return
            try {
                rpc.events(session).collect { event ->
                    if (screen.live?.runtimeId == runtimeId) handleEvent(event)
                }
            } catch (e: IOException) {
                if (e is RpcError && e.status in listOf(401, 403)) { scheduleRefresh(); return }
            }
            partial = ""
            delay(2000)
            operation?.join()
            if (screen.live?.runtimeId != runtimeId) return
            if (!screen.busy) refresh()
            operation?.join()
        }
    }

    private fun handleEvent(event: JSONObject) {
        when (event.optString("type")) {
            "message_start" -> partial = ""
            "message_update" -> {
                val update = event.optJSONObject("assistantMessageEvent")
                val message = event.optJSONObject("message")
                if (message?.optString("role") == "assistant") partial = displayText(message)
                else if (update?.optString("type") == "text_delta" && partial.length < 32768)
                    partial = (partial + update.optString("delta")).take(32768)
            }
            "message_end", "agent_settled", "agent_start", "extension_ui_request", "supervisor" -> scheduleRefresh()
        }
    }

    override fun onCleared() {
        if (::rpc.isInitialized) rpc.close()
        db.close()
    }
}
