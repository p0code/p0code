package dev.p0code.mobile

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ThreadsScreen(vm: Workspace, modifier: Modifier, onOpen: (String) -> Unit) {
    var search by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf("") }
    val titles = vm.projects.associate { it.id to it.title }
    val rows = vm.threads.filter {
        (filter.isEmpty() || it.project == filter) &&
            (it.title.contains(search, true) || it.preview.contains(search, true))
    }
    Column(modifier) {
        OutlinedTextField(
            search,
            { search = it },
            placeholder = { Text("Search threads") },
            singleLine = true,
            shape = CircleShape,
            leadingIcon = { Icon(Icons.Default.Search, null) },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
        )
        LazyRow(
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item { FilterChip(filter.isEmpty(), { filter = "" }, { Text("All") }) }
            items(vm.projects, key = { it.id }) { project ->
                FilterChip(filter == project.id, { filter = project.id }, { Text(project.title) })
            }
        }
        LazyColumn(contentPadding = PaddingValues(bottom = 100.dp)) {
            if (rows.isEmpty()) item {
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 56.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        Icons.Default.Info,
                        null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(28.dp),
                    )
                    Text(
                        if (vm.threads.isEmpty()) "No threads yet" else "No threads match",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        if (vm.threads.isEmpty()) "Start one from the composer on the home screen."
                        else "Try another search or project filter.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            items(rows, key = { it.id }) { row ->
                ListItem(
                    modifier = Modifier.clickable { onOpen(row.id) },
                    overlineContent = {
                        Text(
                            titles[row.project].orEmpty(),
                            maxLines = 1,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    },
                    headlineContent = {
                        Text(row.title, maxLines = 2, fontWeight = FontWeight.SemiBold, overflow = TextOverflow.Ellipsis)
                    },
                    supportingContent = {
                        Text(row.preview.ifBlank { row.model }, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    },
                    trailingContent = { Text(row.status, style = MaterialTheme.typography.labelSmall) },
                )
                HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            }
        }
    }
}

@Composable
internal fun ChatScreen(vm: Workspace, modifier: Modifier) {
    val state = rememberLazyListState()
    Column(modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (vm.messages.isEmpty()) {
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Text(
                    if (vm.pending) "Working…" else "No messages in this thread yet.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else {
            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(),
                reverseLayout = true,
                state = state,
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(vertical = 12.dp),
            ) {
                items(vm.messages.asReversed(), key = { it.id }) { message ->
                    val user = message.type == "user_message"
                    Column(
                        Modifier.fillMaxWidth(),
                        horizontalAlignment = if (user) Alignment.End else Alignment.Start,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Surface(
                            shape = MaterialTheme.shapes.large,
                            color = when (message.type) {
                                "user_message" -> MaterialTheme.colorScheme.primaryContainer
                                "assistant_message" -> MaterialTheme.colorScheme.surfaceContainer
                                else -> MaterialTheme.colorScheme.surfaceContainerHigh
                            },
                        ) {
                            SelectionContainer {
                                Text(
                                    message.text,
                                    Modifier.padding(14.dp),
                                    style = if (message.type.endsWith("_message")) {
                                        MaterialTheme.typography.bodyLarge
                                    } else {
                                        MaterialTheme.typography.bodySmall
                                    },
                                )
                            }
                        }
                        if (message.decisions.isNotEmpty()) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                message.decisions.forEach { decision ->
                                    FilledTonalButton(
                                        enabled = !vm.pending,
                                        onClick = { vm.respond(message, decision) },
                                    ) {
                                        Text(if (decision == "accept") "Allow once" else "Deny")
                                    }
                                }
                            }
                            Text(
                                "Approval requested by the agent.",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
        Surface(
            shape = MaterialTheme.shapes.extraLarge,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
        ) {
            OutlinedTextField(
                vm.draft,
                { vm.draft = it },
                enabled = !vm.pending,
                maxLines = 6,
                placeholder = { Text("Message your agent") },
                shape = MaterialTheme.shapes.extraLarge,
                modifier = Modifier.fillMaxWidth(),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = androidx.compose.ui.graphics.Color.Transparent,
                    unfocusedBorderColor = androidx.compose.ui.graphics.Color.Transparent,
                    focusedContainerColor = androidx.compose.ui.graphics.Color.Transparent,
                    unfocusedContainerColor = androidx.compose.ui.graphics.Color.Transparent,
                ),
                trailingIcon = {
                    if (vm.pending) {
                        CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                    } else {
                        FilledIconButton(
                            onClick = vm::submit,
                            enabled = vm.draft.isNotBlank() && vm.thread.isNotEmpty(),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, "Send")
                        }
                    }
                },
            )
        }
        Spacer(Modifier.height(6.dp))
    }
}
