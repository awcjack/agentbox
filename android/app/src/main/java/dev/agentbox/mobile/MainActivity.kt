package dev.agentbox.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle

class MainActivity : ComponentActivity() {
    private val model by viewModels<AppModel>()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val colors = if (isSystemInDarkTheme()) darkColorScheme(
                primary = Color(0xff71ddc6), onPrimary = Color(0xff00382f),
                primaryContainer = Color(0xff104c44), onPrimaryContainer = Color(0xffacf4e6),
                surface = Color(0xff101719), surfaceContainer = Color(0xff1b2527),
                surfaceContainerHigh = Color(0xff233033), onSurface = Color(0xffe4eeec),
            ) else lightColorScheme(
                primary = Color(0xff006b5b), onPrimary = Color.White,
                primaryContainer = Color(0xffcaf4e8), onPrimaryContainer = Color(0xff003b32),
                surface = Color(0xfff8faf9), surfaceContainer = Color(0xffeaf0ee),
                surfaceContainerHigh = Color(0xffe1ece9), onSurface = Color(0xff182526),
            )
            MaterialTheme(colorScheme = colors) {
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.safeDrawingPadding().imePadding(), contentAlignment = Alignment.TopCenter) {
                        Column(Modifier.widthIn(max = 780.dp).fillMaxSize()) { Agentbox(model) }
                    }
                }
            }
        }
    }
}

@Composable
private fun ColumnScope.Agentbox(model: AppModel) {
    val screen = model.screen
    val owner = LocalLifecycleOwner.current
    val runtime = screen.live?.runtimeId
    LaunchedEffect(runtime, owner) {
        if (runtime != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { model.watch(runtime) }
    }
    LaunchedEffect(owner) {
        var first = true
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            if (!first && model.screen.server != null && !model.screen.busy) model.refresh()
            first = false
        }
    }
    if (screen.busy) LinearProgressIndicator(Modifier.fillMaxWidth()) else Spacer(Modifier.height(4.dp))
    screen.error?.let {
        Surface(color = MaterialTheme.colorScheme.errorContainer, modifier = Modifier.fillMaxWidth()) {
            Text(it, Modifier.padding(14.dp), style = MaterialTheme.typography.bodyMedium)
        }
    }
    when {
        screen.restoring -> Unit
        screen.server == null -> Login(model)
        screen.conversation == null -> Library(model, screen)
        else -> Chat(model, screen)
    }
}

@Composable
private fun Login(model: AppModel) {
    var address by rememberSaveable { mutableStateOf("") }
    // Deliberately not saveable: Android must not serialize a token to the activity state.
    var token by remember { mutableStateOf("") }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(28.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically)) {
        Image(painterResource(R.drawable.ic_agentbox), null, Modifier.size(56.dp))
        Text("Agentbox", style = MaterialTheme.typography.headlineLarge, fontWeight = FontWeight.Bold)
        Text("Connect to your Pi RPC server to open projects and conversations.")
        OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), label = { Text("Server URL") },
            placeholder = { Text("https://pi.example.com") }, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
        OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(), singleLine = true,
            label = { Text("Bearer token or password") }, visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
        Button({ model.login(address, token) }, Modifier.fillMaxWidth().height(52.dp),
            enabled = !model.screen.busy && address.isNotBlank() && token.isNotBlank()) { Text("Connect") }
        Text("This device remembers your login and caches messages for offline reading. Sign out to erase both.",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Refresh(model: AppModel) {
    IconButton(model::refresh, enabled = !model.screen.busy) { Icon(Icons.Default.Refresh, "Refresh") }
}

@Composable
private fun Library(model: AppModel, screen: Screen) {
    var projects by remember { mutableStateOf(false) }
    var archived by rememberSaveable { mutableStateOf(false) }
    var search by remember { mutableStateOf<String?>(null) }
    var signOut by remember { mutableStateOf(false) }
    var account by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<Pair<Conversation, Action>?>(null) }
    val active = screen.running.associateBy { it.id }
    val rows = screen.sessions.filter { (it.archived && it.id !in active) == archived && it.name.contains(search.orEmpty(), true) }
    Box(Modifier.fillMaxSize()) {
        Column {
            Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    Row(Modifier.clickable { projects = true }.padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f, fill = false)) {
                            Text(if (screen.online) "AGENTBOX" else "AGENTBOX  ·  CACHED", style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary)
                            Text(screen.profile.ifBlank { "Projects" }, style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        Icon(Icons.Default.KeyboardArrowDown, "Choose project")
                    }
                    DropdownMenu(projects, { projects = false }) {
                        screen.projects.forEach { name ->
                            DropdownMenuItem({ Text(name) }, { projects = false; search = null; model.selectProject(name) })
                        }
                    }
                }
                IconButton({ search = if (search == null) "" else null }) { Icon(Icons.Default.Search, "Search sessions") }
                Refresh(model)
                Box {
                    IconButton({ account = true }) { Icon(Icons.Default.MoreVert, "Account") }
                    DropdownMenu(account, { account = false }) {
                        Text(screen.server.orEmpty(), Modifier.padding(16.dp), style = MaterialTheme.typography.bodySmall)
                        DropdownMenuItem({ Text("Sign out") }, { account = false; signOut = true })
                    }
                }
            }
            search?.let { OutlinedTextField(it, { query -> search = query }, Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                placeholder = { Text("Search by title") }, singleLine = true) }
            TabRow(if (archived) 1 else 0) {
                Tab(!archived, { archived = false }, text = { Text("Sessions") })
                Tab(archived, { archived = true }, text = { Text("Archived") })
            }
            if (rows.isEmpty() && !screen.busy) {
                Text(when {
                    !search.isNullOrBlank() -> "No matching conversations."
                    archived -> "No archived conversations in this project."
                    else -> "No conversations yet. Start a new session."
                }, Modifier.padding(24.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            key(screen.profile, archived) {
                LazyColumn(contentPadding = PaddingValues(bottom = 96.dp)) {
                    items(rows, key = { it.id }) { row ->
                        SessionRow(row, active[row.id], model) { action ->
                            if (action in setOf(Action.ARCHIVE, Action.DELETE)) confirm = row to action
                            else model.act(row, action)
                        }
                        HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = MaterialTheme.colorScheme.outlineVariant)
                    }
                }
            }
        }
        if (!archived && screen.online && !screen.writing) {
            ExtendedFloatingActionButton(model::create, Modifier.align(Alignment.BottomEnd).padding(18.dp),
                containerColor = MaterialTheme.colorScheme.primary) {
                Icon(Icons.Default.Add, null); Spacer(Modifier.width(8.dp)); Text("New session")
            }
        }
    }
    if (signOut) Confirm("Sign out?", "This removes the login and cached conversations from this device only.", "Sign out",
        { signOut = false }, model::logout)
    confirm?.let { (row, action) ->
        val purge = action == Action.DELETE
        Confirm(if (purge) "Delete permanently?" else "Archive session?",
            if (purge) "Remove “${row.name}” from the server and this device? This cannot be undone."
            else "Move “${row.name}” to Archived on the server? Server retention settings apply.",
            if (purge) "Delete permanently" else "Archive", { confirm = null }, { model.act(row, action) })
    }
}

@Composable
private fun SessionRow(row: Conversation, live: Live?, model: AppModel, act: (Action) -> Unit) {
    var opened by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().clickable { model.open(row.id) }.padding(start = 18.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = 16.dp)) {
            Text(row.name, maxLines = 2, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(5.dp))
            Text(listOfNotNull(if (row.pinned) "Pinned" else null, live?.activity?.replace('_', ' '),
                row.modifiedAt.take(10).ifBlank { null }).joinToString("  ·  "), style = MaterialTheme.typography.labelMedium,
                color = if (live != null || row.pinned) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (row.version.isNotEmpty()) Box {
            IconButton({ opened = true }) { Icon(Icons.Default.MoreVert, "Actions for ${row.name}") }
            DropdownMenu(opened, { opened = false }) {
                DropdownMenuItem({ Text(if (row.pinned) "Unpin" else "Pin against cleanup") },
                    { opened = false; act(Action.PIN) }, enabled = model.screen.online)
                DropdownMenuItem({ Text("Clear cached messages") }, { opened = false; act(Action.EVICT) })
                if (live == null && !row.archived) DropdownMenuItem({ Text("Archive") },
                    { opened = false; act(Action.ARCHIVE) }, enabled = model.screen.online)
                if (live == null && row.archived && !row.pinned) DropdownMenuItem(
                    { Text("Delete permanently", color = MaterialTheme.colorScheme.error) },
                    { opened = false; act(Action.DELETE) }, enabled = model.screen.online)
            }
        }
    }
}

@Composable
private fun Confirm(title: String, text: String, action: String, dismiss: () -> Unit, submit: () -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) }, text = { Text(text) },
        confirmButton = { TextButton({ dismiss(); submit() }) { Text(action, color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(dismiss) { Text("Cancel") } })
}

@Composable
private fun ColumnScope.Chat(model: AppModel, screen: Screen) {
    val conversation = requireNotNull(screen.conversation)
    val live = screen.live
    var discard by remember { mutableStateOf(false) }
    val back = { if (model.draft.isBlank()) model.back() else discard = true }
    BackHandler { if (!screen.writing) back() }
    if (discard) Confirm("Discard draft?", "Your unsent message will be lost.", "Discard", { discard = false }, model::back)
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        IconButton(back, enabled = !screen.writing) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
        Column(Modifier.weight(1f).padding(vertical = 10.dp)) {
            Text(conversation.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val status = if (!screen.online) "Cached" else live?.activity?.replace('_', ' ') ?: if (conversation.archived) "Archived" else "Saved"
            Text("${screen.profile}  ·  $status", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        }
        Refresh(model)
    }
    HorizontalDivider()
    LazyColumn(Modifier.weight(1f).fillMaxWidth(), reverseLayout = true, contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        if (model.partial.isNotEmpty()) item("stream") { Bubble("assistant", model.partial) }
        items(screen.messages.asReversed(), key = { "entry:${it.entryId}" }) { Bubble(it.role, it.text) }
        if (screen.hasOlder) item { TextButton(model::older, enabled = !screen.busy) { Text("Load older messages") } }
        if (screen.messages.isEmpty() && !screen.busy && model.partial.isBlank()) item {
            Text(if (screen.online) "Start a conversation below." else "No messages cached on this device.",
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    if (live?.question != null) QuestionPanel(live.question, screen, model)
    else Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(model.draft, { model.draft = it }, Modifier.weight(1f), enabled = !screen.writing,
            shape = RoundedCornerShape(22.dp), maxLines = 6,
            placeholder = { Text(if (live == null) "Message to resume…" else "Message Pi…") })
        Spacer(Modifier.width(8.dp))
        if (live?.activity == "running") TextButton(model::stop, enabled = !screen.writing && screen.online) { Text("Stop") }
        else FilledIconButton(model::send, enabled = !screen.writing && screen.online && model.draft.isNotBlank()) {
            Icon(Icons.AutoMirrored.Filled.Send, "Send")
        }
    }
}

@Composable
private fun Bubble(role: String, text: String) {
    val user = role == "user"
    val tool = role == "toolResult" || role == "bashExecution"
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (user) Alignment.End else Alignment.Start) {
        if (!user) Text(if (role == "assistant") "Pi" else role, style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.primary)
        Surface(shape = RoundedCornerShape(16.dp), color = when {
            user -> MaterialTheme.colorScheme.primaryContainer
            tool -> MaterialTheme.colorScheme.surfaceContainer
            else -> MaterialTheme.colorScheme.surface
        }) {
            SelectionContainer {
                Text(text, if (user || tool) Modifier.padding(14.dp) else Modifier.padding(vertical = 4.dp),
                    style = if (tool) MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace) else MaterialTheme.typography.bodyLarge)
            }
        }
    }
}

@Composable
private fun QuestionPanel(question: Question, screen: Screen, model: AppModel) {
    var value by remember(question.id) { mutableStateOf("") }
    val enabled = !screen.writing && screen.online
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()).padding(16.dp)) {
            Text(question.title, fontWeight = FontWeight.SemiBold)
            Text(question.message)
            when (question.method) {
                "confirm" -> Row {
                    TextButton({ model.answer(question, "false") }, enabled = enabled) { Text("Decline") }
                    Button({ model.answer(question, "true") }, enabled = enabled) { Text("Confirm") }
                }
                "select" -> question.options.forEach { option ->
                    TextButton({ model.answer(question, option) }, enabled = enabled) { Text(option) }
                }
                "input", "editor" -> {
                    OutlinedTextField(value, { value = it }, Modifier.fillMaxWidth())
                    Button({ model.answer(question, value) }, enabled = enabled) { Text("Submit") }
                }
            }
            if (question.method != "confirm") TextButton({ model.answer(question, null) }, enabled = enabled) { Text("Cancel") }
        }
    }
}
