package dev.p0code.mobile

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.*
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.layout.ContentScale
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

class MainActivity : ComponentActivity() {
    private val workspace by viewModels<Workspace>()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val dark = isSystemInDarkTheme()
            val context = LocalContext.current
            val scheme = when {
                Build.VERSION.SDK_INT >= 31 && dark -> dynamicDarkColorScheme(context)
                Build.VERSION.SDK_INT >= 31 -> dynamicLightColorScheme(context)
                dark -> darkColorScheme(primary = Color(0xFF84D8C6))
                else -> lightColorScheme(primary = Color(0xFF006B5C))
            }
            MaterialTheme(colorScheme = scheme) { App(workspace) }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(vm: Workspace) {
    val detail = vm.creating || vm.thread.isNotEmpty()
    val current = vm.threads.find { it.id == vm.thread }
    fun back() {
        if (!vm.pending) {
            if (detail) vm.open("") else vm.disconnect()
        }
    }
    BackHandler(vm.connected || vm.connecting) { back() }
    val notifications = remember { SnackbarHostState() }
    LaunchedEffect(vm.error) {
        if (vm.error.isNotEmpty()) {
            notifications.showSnackbar(vm.error, duration = SnackbarDuration.Long)
            vm.error = ""
        }
    }
    Scaffold(
        modifier = Modifier.imePadding(),
        snackbarHost = { SnackbarHost(notifications) },
        topBar = {
            TopAppBar(
                navigationIcon = {
                    if (vm.connected || vm.connecting) IconButton(onClick = ::back, enabled = !vm.pending) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                    }
                },
                title = {
                    val title = when {
                        vm.creating -> "New thread"
                        detail -> current?.title ?: "Thread"
                        vm.connected -> "Threads"
                        else -> "p0code"
                    }
                    Column {
                        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
                        val subtitle = if (detail) current?.model.orEmpty() else vm.origin.substringAfter("://")
                        if (subtitle.isNotBlank()) Text(subtitle, style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            )
        },
        floatingActionButton = {
            if (vm.connected && !detail && vm.projects.isNotEmpty() && vm.catalog.isNotEmpty()) {
                ExtendedFloatingActionButton(onClick = {
                    vm.project = vm.projects.first()
                    vm.model = vm.catalog.first()
                    vm.creating = true
                }, icon = { Icon(Icons.Default.Add, null) }, text = { Text("New thread") })
            }
        }
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.TopCenter) {
            val width = Modifier.widthIn(max = 760.dp).fillMaxSize()
            when {
                vm.connecting -> Column(width, Arrangement.Center, Alignment.CenterHorizontally) {
                    CircularProgressIndicator()
                    Text("Connecting…", Modifier.padding(16.dp))
                }
                !vm.connected -> PairScreen(vm, width)
                detail -> Chat(vm, width)
                else -> Threads(vm, width)
            }
        }
    }
}

@Composable
private fun PairScreen(vm: Workspace, modifier: Modifier) {
    var link by remember { mutableStateOf("") }
    var removing by remember { mutableStateOf<String?>(null) }
    val pairing = remember(link) { runCatching { parsePairing(link) }.getOrNull() }
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let { link = it }
    }
    Column(modifier.verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        if (vm.saved.isNotEmpty()) {
            Text("Your machines", style = MaterialTheme.typography.titleMedium)
            vm.saved.forEach { host ->
                FilledTonalButton(onClick = { vm.connect(host) }, modifier = Modifier.fillMaxWidth(),
                    shape = MaterialTheme.shapes.large, contentPadding = PaddingValues(start = 20.dp, end = 4.dp, top = 6.dp, bottom = 6.dp)) {
                    Text(host.substringAfter("://"), Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    IconButton(onClick = { removing = host }) { Icon(Icons.Default.Delete, "Forget machine") }
                }
            }
            HorizontalDivider()
        }
        Surface(shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.primaryContainer) {
            Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Surface(shape = CircleShape, color = Color(0xFF36635F)) {
                    Image(painterResource(R.drawable.mark), null, Modifier.size(64.dp), contentScale = ContentScale.Crop)
                }
                Text("Pair a machine", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.SemiBold)
                Text("Open Sharing & access in p0code on your computer. Scan its pairing code or paste your link below.",
                    style = MaterialTheme.typography.bodyLarge)
                Button(onClick = {
                    scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                        .setBeepEnabled(false).setOrientationLocked(false).setPrompt("Scan your p0code pairing code"))
                }, modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                    Text("Scan QR code")
                }
            }
        }
        OutlinedTextField(link, { link = it }, label = { Text("Pairing link") },
            modifier = Modifier.fillMaxWidth(), singleLine = true, visualTransformation = PasswordVisualTransformation(),
            shape = MaterialTheme.shapes.large, isError = link.isNotBlank() && pairing == null,
            supportingText = { Text(when {
                pairing != null -> "Connect to " + pairing.origin
                link.isNotBlank() -> "Check the HTTPS address and pairing token."
                else -> "Use an HTTPS link from a machine you trust."
            }) })
        FilledTonalButton(onClick = { pairing?.let { vm.connect(it.origin, it) } },
            enabled = pairing != null, modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Connect") }
    }
    removing?.let { host ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text("Forget machine?") },
            text = { Text("Remove $host from this phone. You can revoke its session on the host.") },
            confirmButton = { TextButton(onClick = { vm.forget(host); removing = null }) { Text("Forget") } },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("Cancel") } })
    }
}

@Composable
private fun Threads(vm: Workspace, modifier: Modifier) {
    var search by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf("") }
    val titles = vm.projects.associate { it.id to it.title }
    val rows = vm.threads.filter {
        (filter.isEmpty() || it.project == filter) &&
            (it.title.contains(search, true) || it.preview.contains(search, true))
    }
    Column(modifier) {
        OutlinedTextField(search, { search = it }, placeholder = { Text("Search threads") },
            singleLine = true, shape = CircleShape, leadingIcon = { Icon(Icons.Default.Search, null) },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp))
        LazyRow(contentPadding = PaddingValues(16.dp, 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            item { FilterChip(filter.isEmpty(), { filter = "" }, { Text("All") }) }
            items(vm.projects, key = { it.id }) { p ->
                FilterChip(filter == p.id, { filter = p.id }, { Text(p.title) })
            }
        }
        LazyColumn(contentPadding = PaddingValues(bottom = 100.dp)) {
            if (rows.isEmpty()) item { Text("No threads here yet.", Modifier.padding(24.dp)) }
            items(rows, key = { it.id }) { row ->
                ListItem(modifier = Modifier.clickable { vm.open(row.id) },
                    overlineContent = { Text(titles[row.project].orEmpty(), maxLines = 1, color = MaterialTheme.colorScheme.primary) },
                    headlineContent = { Text(row.title, maxLines = 2, fontWeight = FontWeight.SemiBold, overflow = TextOverflow.Ellipsis) },
                    supportingContent = { Text(row.preview.ifBlank { row.model }, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                    trailingContent = { Text(row.status, style = MaterialTheme.typography.labelSmall) })
                HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T> Choice(label: String, options: List<T>, selected: T?, name: (T) -> String, choose: (T) -> Unit) {
    var showing by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { showing = true }, modifier = Modifier.fillMaxWidth(), shape = MaterialTheme.shapes.large) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.labelSmall)
            Text(selected?.let(name) ?: label, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Icon(Icons.Default.ArrowDropDown, null)
    }
    if (showing) ModalBottomSheet(onDismissRequest = { showing = false }) {
        var query by remember { mutableStateOf("") }
        OutlinedTextField(query, { query = it }, label = { Text(label) }, singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(16.dp))
        LazyColumn {
            items(options.filter { name(it).contains(query, true) }) { value ->
                ListItem(headlineContent = { Text(name(value)) },
                    trailingContent = { if (value == selected) Icon(Icons.Default.Check, null) },
                    modifier = Modifier.clickable { choose(value); showing = false })
            }
        }
    }
}

@Composable
private fun Chat(vm: Workspace, modifier: Modifier) {
    val state = rememberLazyListState()
    Column(modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (vm.creating) {
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                Choice("Project", vm.projects, vm.project, { it.title }) { vm.project = it }
                Choice("Provider and model", vm.catalog, vm.model, { it.label }) { vm.model = it }
                Text("Starts in the project root. Commands and edits require approval.",
                    Modifier.padding(12.dp), style = MaterialTheme.typography.bodySmall)
            }
        } else {
            LazyColumn(Modifier.weight(1f).fillMaxWidth(), reverseLayout = true, state = state,
                verticalArrangement = Arrangement.spacedBy(12.dp), contentPadding = PaddingValues(vertical = 12.dp)) {
                items(vm.messages.asReversed(), key = { it.id }) { message ->
                    val user = message.type == "user_message"
                    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (user) Alignment.End else Alignment.Start) {
                        Surface(shape = MaterialTheme.shapes.large, color = when (message.type) {
                            "user_message" -> MaterialTheme.colorScheme.primaryContainer
                            "assistant_message" -> MaterialTheme.colorScheme.surfaceContainer
                            else -> MaterialTheme.colorScheme.surfaceContainerHigh
                        }) {
                            SelectionContainer {
                                Text(message.text, Modifier.padding(14.dp), style = if (message.type.endsWith("_message"))
                                    MaterialTheme.typography.bodyLarge else MaterialTheme.typography.bodySmall)
                            }
                        }
                        if (message.decisions.isNotEmpty()) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                message.decisions.forEach { decision ->
                                    FilledTonalButton(enabled = !vm.pending,
                                        onClick = { vm.respond(message, decision) }) {
                                        Text(if (decision == "accept") "Allow once" else "Deny")
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        OutlinedTextField(vm.draft, { vm.draft = it }, enabled = !vm.pending, maxLines = 5,
            placeholder = { Text("Message your agent") }, shape = MaterialTheme.shapes.extraLarge,
            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
            trailingIcon = {
                if (vm.pending) CircularProgressIndicator(Modifier.size(24.dp))
                else FilledIconButton(onClick = vm::submit, enabled = vm.draft.isNotBlank()) {
                    Icon(Icons.AutoMirrored.Filled.Send, "Send")
                }
            })
    }
}
