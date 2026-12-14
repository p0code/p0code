package dev.p0code.mobile

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(vm: Workspace) {
    var route by rememberSaveable { mutableStateOf(Route.Compose) }
    var threadOrigin by rememberSaveable { mutableStateOf(Route.Compose) }
    val notifications = remember { SnackbarHostState() }

    LaunchedEffect(vm.error) {
        if (vm.error.isNotEmpty()) {
            notifications.showSnackbar(vm.error, duration = SnackbarDuration.Long)
            vm.error = ""
        }
    }
    LaunchedEffect(vm.thread) {
        if (vm.thread.isNotEmpty()) route = Route.Thread
    }
    LaunchedEffect(vm.connected) {
        if (vm.connected) {
            if (route == Route.Connect || route == Route.Direct || route == Route.Manual || route == Route.Account) {
                threadOrigin = Route.Compose
                route = Route.Compose
            }
        } else if (route == Route.Thread || route == Route.Threads || route == Route.Relay) {
            threadOrigin = Route.Compose
            route = Route.Connect
        }
    }

    fun back() {
        if (vm.pending) return
        route = when (route) {
            Route.Thread -> {
                vm.open("")
                threadOrigin
            }
            Route.Threads -> Route.Compose
            Route.Connect -> Route.Compose
            Route.Direct, Route.Manual, Route.Relay, Route.Account -> Route.Connect
            Route.Compose -> Route.Compose
        }
        if (route == Route.Compose) threadOrigin = Route.Compose
    }
    BackHandler(route != Route.Compose) { back() }

    val current = vm.threads.find { it.id == vm.thread }
    val title = when (route) {
        Route.Compose -> "p0code"
        Route.Threads -> "Threads"
        Route.Thread -> current?.title ?: "Thread"
        Route.Connect -> "Link a machine"
        Route.Direct -> "Pairing link"
        Route.Manual -> "Relay and pairing code"
        Route.Relay -> "Relay settings"
        Route.Account -> "T3 Connect"
    }
    val subtitle = when (route) {
        Route.Compose, Route.Threads, Route.Connect, Route.Direct, Route.Manual -> machineSubtitle(vm)
        Route.Thread -> current?.model.orEmpty()
        else -> ""
    }

    Scaffold(
        modifier = Modifier.imePadding(),
        snackbarHost = { SnackbarHost(notifications) },
        topBar = {
            TopAppBar(
                navigationIcon = {
                    if (route != Route.Compose) {
                        IconButton(onClick = ::back, enabled = !vm.pending) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                        }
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
                    if (route == Route.Compose && vm.connected) {
                        IconButton(onClick = { route = Route.Threads }) {
                            Icon(Icons.AutoMirrored.Filled.List, "Threads")
                        }
                    }
                    if (route == Route.Compose || route == Route.Threads) {
                        IconButton(onClick = { route = Route.Connect }) {
                            Icon(Icons.Default.Settings, "Machines and relay")
                        }
                    }
                }
            )
        },
        floatingActionButton = {
            if (route == Route.Threads && vm.connected) {
                ExtendedFloatingActionButton(
                    onClick = { threadOrigin = Route.Compose; route = Route.Compose },
                    icon = { Icon(Icons.Default.Add, null) },
                    text = { Text("New thread") }
                )
            }
        }
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.TopCenter) {
            val width = Modifier.widthIn(max = 760.dp).fillMaxSize()
            when (route) {
                Route.Compose -> ComposerScreen(
                    vm = vm,
                    modifier = width,
                    onLink = { route = Route.Connect },
                    onAccount = { route = Route.Account },
                    onThreads = { route = Route.Threads },
                    onOpenThread = { id -> threadOrigin = Route.Compose; vm.open(id) },
                )
                Route.Threads -> ThreadsScreen(
                    vm = vm,
                    modifier = width,
                    onOpen = { id -> threadOrigin = Route.Threads; vm.open(id) },
                )
                Route.Thread -> ChatScreen(vm, width)
                Route.Connect -> ConnectScreen(
                    vm = vm,
                    modifier = width,
                    onDirect = { route = Route.Direct },
                    onManual = { route = Route.Manual },
                    onAccount = { route = Route.Account },
                    onRelay = { route = Route.Relay },
                )
                Route.Direct -> DirectLinkScreen(
                    vm = vm,
                    modifier = width,
                    onManual = { route = Route.Manual },
                )
                Route.Manual -> ManualLinkScreen(
                    vm = vm,
                    modifier = width,
                    onDirect = { route = Route.Direct },
                )
                Route.Relay -> RelayScreen(vm, width)
                Route.Account -> T3ConnectScreen(vm, width, onBack = { route = Route.Connect })
            }
        }
    }
}

internal fun machineSubtitle(vm: Workspace): String {
    if (!vm.connected) return ""
    return vm.machine.ifBlank { vm.origin.substringAfter("://") }
}
