package dev.p0code.mobile

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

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

private enum class Route { Compose, Threads, Thread, Connect, Direct, Manual, Relay, Account }

private fun mainRoute(route: Route) = route == Route.Compose || route == Route.Thread || route == Route.Threads

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(vm: Workspace) {
    var route by rememberSaveable { mutableStateOf(Route.Compose) }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val pages = key(vm.openThreads) { rememberSaveableStateHolder() }
    val notifications = remember { SnackbarHostState() }
    fun navigate(id: String) {
        vm.open(id)
        route = if (id.isEmpty()) Route.Compose else Route.Thread
        if (drawer.isOpen) scope.launch { drawer.close() }
    }
    fun back() {
        if (drawer.isOpen) { scope.launch { drawer.close() }; return }
        route = when (route) {
            Route.Thread -> { vm.open(""); Route.Threads }
            Route.Threads -> Route.Compose
            Route.Connect -> if (vm.connected && vm.threads.isNotEmpty()) Route.Threads else Route.Compose
            Route.Direct, Route.Manual, Route.Relay, Route.Account -> Route.Connect
            Route.Compose -> Route.Compose
        }
    }
    BackHandler(route != Route.Compose || drawer.isOpen) { back() }
    LaunchedEffect(vm.error) {
        if (vm.error.isNotEmpty()) {
            notifications.showSnackbar(vm.error, duration = SnackbarDuration.Long)
            vm.error = ""
        }
    }
    LaunchedEffect(vm.thread) {
        if (vm.thread.isNotEmpty()) route = Route.Thread
        else if (route == Route.Thread) route = Route.Threads
    }
    LaunchedEffect(vm.connected) {
        if (vm.connected && vm.thread.isEmpty() && route != Route.Relay) {
            route = if (vm.draft.isBlank() && vm.threads.isNotEmpty()) Route.Threads else Route.Compose
        } else if (!vm.connected && route in listOf(Route.Thread, Route.Threads, Route.Relay)) {
            route = Route.Connect
        }
    }
    LaunchedEffect(route, vm.connected) {
        if (!vm.connected || !mainRoute(route)) drawer.snapTo(DrawerValue.Closed)
    }
    val current = vm.threads.find { it.id == vm.thread }
    val main = mainRoute(route)
    val title = when (route) {
        Route.Compose -> if (vm.connected) "New thread" else "p0code"
        Route.Threads -> "Threads · ${vm.threads.size}"
        Route.Thread -> current?.title ?: "Thread"
        Route.Connect -> "Machines"
        Route.Direct -> "Pairing link"
        Route.Manual -> "Relay and pairing code"
        Route.Relay -> "Relay settings"
        Route.Account -> "T3 Connect"
    }
    val subtitle = if (route == Route.Thread) listOfNotNull(
        vm.projects.find { it.id == current?.project }?.title, current?.model
    ).filter { it.isNotBlank() }.joinToString(" · ") else machineSubtitle(vm)

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val sidebar = vm.connected && main && maxWidth >= 840.dp
        val canBrowse = vm.connected && main && !sidebar && route != Route.Threads
        ModalNavigationDrawer(
            drawerState = drawer,
            gesturesEnabled = canBrowse,
            drawerContent = {
                ModalDrawerSheet {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("Threads · ${vm.threads.size}", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                        IconButton(onClick = { navigate("") }) { Icon(Icons.Default.Add, "New thread") }
                    }
                    if (canBrowse) ThreadsScreen(vm, Modifier.fillMaxSize(), ::navigate)
                }
            }
        ) {
            Scaffold(
                modifier = Modifier.imePadding(),
                snackbarHost = { SnackbarHost(notifications) },
                topBar = {
                    TopAppBar(
                        navigationIcon = {
                            if (canBrowse) {
                                IconButton(onClick = { scope.launch { drawer.open() } }) {
                                    Icon(Icons.AutoMirrored.Filled.List, "All threads")
                                }
                            } else if (!main) {
                                IconButton(onClick = ::back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
                            }
                        },
                        title = {
                            Column {
                                Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
                                if (subtitle.isNotBlank()) Text(subtitle, style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1,
                                    overflow = TextOverflow.Ellipsis)
                            }
                        },
                        actions = {
                            if (route == Route.Relay && vm.selfRelay) {
                                IconButton(onClick = vm::refreshRelay, enabled = !vm.relayLoading && !vm.relayBusy) {
                                    Icon(Icons.Default.Refresh, "Refresh relay status")
                                }
                            }
                            if (route == Route.Thread || sidebar) {
                                IconButton(onClick = { navigate("") }) { Icon(Icons.Default.Add, "New thread") }
                            }
                            if (main) {
                                IconButton(onClick = { if (vm.thread.isNotEmpty()) vm.open(""); route = Route.Connect }) {
                                    Icon(Icons.Default.Settings, "Machines and relay")
                                }
                            }
                        }
                    )
                },
                floatingActionButton = {
                    if (route == Route.Threads && vm.connected && !sidebar) {
                        ExtendedFloatingActionButton(
                            onClick = { navigate("") },
                            icon = { Icon(Icons.Default.Add, null) },
                            text = { Text("New thread") }
                        )
                    }
                }
            ) { padding ->
                Row(Modifier.fillMaxSize().padding(padding)) {
                    if (sidebar) {
                        ThreadsScreen(vm, Modifier.width(330.dp).fillMaxHeight(), ::navigate)
                        VerticalDivider()
                    }
                    Column(Modifier.weight(1f).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally) {
                        if (main && vm.connected) OpenThreadBar(vm, ::navigate) { id ->
                            pages.removeState(id)
                            vm.closeTab(id)
                        }
                        val width = Modifier.widthIn(max = 760.dp).fillMaxSize()
                        when (if (sidebar && route == Route.Threads) Route.Compose else route) {
                            Route.Compose -> ComposerScreen(vm, width, { route = Route.Connect }, { route = Route.Account })
                            Route.Threads -> ThreadsScreen(vm, width, ::navigate)
                            Route.Thread -> if (vm.thread.isNotEmpty()) pages.SaveableStateProvider(vm.thread) {
                                key(vm.thread) { ChatScreen(vm, width) }
                            }
                            Route.Connect -> ConnectScreen(vm, width,
                                onDirect = { route = Route.Direct }, onManual = { route = Route.Manual },
                                onAccount = { route = Route.Account }, onRelay = { route = Route.Relay })
                            Route.Direct -> DirectLinkScreen(vm, width) { route = Route.Manual }
                            Route.Manual -> ManualLinkScreen(vm, width) { route = Route.Direct }
                            Route.Relay -> RelayScreen(vm, width)
                            Route.Account -> T3ConnectScreen(vm, width) { route = Route.Connect }
                        }
                    }
                }
            }
        }
    }
}

internal fun machineSubtitle(vm: Workspace): String {
    if (!vm.connected) return ""
    return vm.machine.ifBlank { vm.origin.substringAfter("://") }
}
