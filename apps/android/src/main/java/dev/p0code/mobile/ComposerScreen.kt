package dev.p0code.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ComposerScreen(
    vm: Workspace,
    modifier: Modifier,
    onLink: () -> Unit,
    onAccount: () -> Unit,
    onThreads: () -> Unit,
    onOpenThread: (String) -> Unit,
) {
    // Pick the usual starting points without touching the prompt, and never send it.
    LaunchedEffect(vm.connected, vm.projects, vm.catalog) {
        if (!vm.connected) return@LaunchedEffect
        if (vm.project == null) vm.project = vm.projects.firstOrNull()
        if (vm.model == null) vm.model = vm.catalog.firstOrNull()
    }

    fun send() {
        if (vm.pending || vm.connecting) return
        if (!vm.connected) {
            onLink()
            return
        }
        if (vm.draft.isBlank()) return
        val project = vm.project ?: vm.projects.firstOrNull()
        val model = vm.model ?: vm.catalog.firstOrNull()
        if (project == null) {
            vm.error = "This machine has no project to start a thread in."
            return
        }
        if (model == null) {
            vm.error = "No provider model is available on this machine."
            return
        }
        vm.project = project
        vm.model = model
        vm.creating = true
        vm.submit()
    }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.primaryContainer, modifier = Modifier.size(52.dp)) {
                Image(
                    painterResource(R.drawable.mark),
                    contentDescription = null,
                    Modifier.fillMaxSize().clip(CircleShape),
                    contentScale = ContentScale.Crop,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    if (vm.connected) "What should we build?" else "Your prompt, ready when you are",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    when {
                        vm.connected -> "Describe the change. You approve commands and edits as they come."
                        else -> "Write it now. Link a machine when you're ready and this prompt stays here."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        PromptCard(vm, ::send)
        if (vm.connecting) ConnectingCard(vm)
        if (!vm.connected) LinkCard(onLink, onAccount)
        if (vm.connected && vm.projects.isEmpty()) {
            Surface(
                shape = MaterialTheme.shapes.large,
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
            ) {
                Text(
                    "This machine has no projects yet. Add one on your computer, then reconnect.",
                    Modifier.padding(16.dp),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
        if (vm.threads.isNotEmpty()) RecentThreads(vm, onThreads, onOpenThread)
        Spacer(Modifier.height(8.dp))
    }
}

@Composable
private fun PromptCard(vm: Workspace, send: () -> Unit) {
    Surface(
        shape = MaterialTheme.shapes.extraLarge,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            OutlinedTextField(
                value = vm.draft,
                onValueChange = { vm.draft = it },
                placeholder = {
                    Text(
                        if (vm.connected) "Ask your agent to build, fix or explain…"
                        else "Type the prompt you want to send once linked…"
                    )
                },
                minLines = 5,
                maxLines = 12,
                modifier = Modifier.fillMaxWidth(),
                shape = MaterialTheme.shapes.large,
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = androidx.compose.ui.graphics.Color.Transparent,
                    unfocusedBorderColor = androidx.compose.ui.graphics.Color.Transparent,
                    focusedContainerColor = androidx.compose.ui.graphics.Color.Transparent,
                    unfocusedContainerColor = androidx.compose.ui.graphics.Color.Transparent,
                ),
            )
            if (vm.connected) {
                if (vm.projects.isNotEmpty()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Choice(
                            "Project", vm.projects, vm.project, { it.title },
                            modifier = Modifier.weight(1f),
                        ) { vm.project = it }
                        Choice(
                            "Provider and model", vm.catalog, vm.model, { it.label },
                            modifier = Modifier.weight(1f),
                        ) { vm.model = it }
                    }
                }
            } else {
                Text(
                    "A machine must be linked before this can send. Nothing is sent automatically.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AssistChip(
                    onClick = {},
                    enabled = false,
                    label = { Text("Approval required") },
                    leadingIcon = { Icon(Icons.Default.Lock, null, Modifier.size(16.dp)) },
                )
                Spacer(Modifier.weight(1f))
                FilledIconButton(
                    onClick = send,
                    enabled = vm.draft.isNotBlank() && !vm.pending && !vm.connecting,
                    modifier = Modifier.size(50.dp),
                ) {
                    if (vm.pending) {
                        CircularProgressIndicator(
                            Modifier.size(22.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.onPrimary,
                        )
                    } else {
                        Icon(Icons.AutoMirrored.Filled.Send, if (vm.connected) "Send" else "Link to send")
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectingCard(vm: Workspace) {
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.secondaryContainer) {
        Row(
            Modifier.fillMaxWidth().padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
            Text(
                "Connecting to ${vm.origin.substringAfter("://")}…",
                style = MaterialTheme.typography.bodyMedium,
            )
        }
    }
}

@Composable
private fun LinkCard(onLink: () -> Unit, onAccount: () -> Unit) {
    Surface(shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.primaryContainer) {
        Column(Modifier.fillMaxWidth().padding(22.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                "Link a machine to send",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                "Scan a pairing QR, paste a one-time link, use a relay host and pairing code, or sign in with T3 Connect. Your prompt stays here until you send it yourself.",
                style = MaterialTheme.typography.bodyMedium,
            )
            Button(onClick = onLink, modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Icon(Icons.Default.Share, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Link a machine")
            }
            TextButton(onClick = onAccount, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.Default.AccountCircle, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Sign in with T3 Connect (unofficial)")
            }
        }
    }
}

@Composable
private fun RecentThreads(vm: Workspace, onThreads: () -> Unit, onOpenThread: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Recent threads",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onThreads) { Text("See all") }
        }
        vm.threads.take(3).forEach { row ->
            Surface(
                shape = MaterialTheme.shapes.large,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier.fillMaxWidth().clickable { onOpenThread(row.id) },
            ) {
                Row(
                    Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            row.title,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            row.preview.ifBlank { row.model }.ifBlank { row.status },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(
                        Icons.AutoMirrored.Filled.ArrowForward,
                        null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun <T> Choice(
    label: String,
    options: List<T>,
    selected: T?,
    name: (T) -> String,
    modifier: Modifier = Modifier,
    choose: (T) -> Unit,
) {
    var showing by remember { mutableStateOf(false) }
    OutlinedButton(
        onClick = { showing = true },
        modifier = modifier,
        shape = MaterialTheme.shapes.large,
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
            )
            Text(
                selected?.let(name) ?: "Choose",
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Icon(Icons.Default.ArrowDropDown, null, Modifier.size(20.dp))
    }
    if (showing) ModalBottomSheet(
        onDismissRequest = { showing = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        var query by remember { mutableStateOf("") }
        Text(
            label,
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
        )
        OutlinedTextField(
            query,
            { query = it },
            placeholder = { Text("Search") },
            singleLine = true,
            leadingIcon = { Icon(Icons.Default.Search, null) },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
        )
        val matches = options.filter { name(it).contains(query, true) }
        LazyColumn(contentPadding = PaddingValues(bottom = 24.dp)) {
            if (matches.isEmpty()) item {
                Text(
                    "Nothing available here.",
                    Modifier.padding(24.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            items(matches.size) { index ->
                val value = matches[index]
                ListItem(
                    headlineContent = { Text(name(value)) },
                    trailingContent = { if (value == selected) Icon(Icons.Default.Check, "Selected") },
                    modifier = Modifier.clickable { choose(value); showing = false },
                )
            }
        }
    }
}
