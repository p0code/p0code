package dev.p0code.mobile

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import okhttp3.HttpUrl.Companion.toHttpUrl

@Composable
internal fun ConnectScreen(
    vm: Workspace,
    modifier: Modifier,
    onDirect: () -> Unit,
    onManual: () -> Unit,
    onAccount: () -> Unit,
    onRelay: () -> Unit,
) {
    var removing by remember { mutableStateOf<String?>(null) }
    var scanned by remember { mutableStateOf<Pairing?>(null) }
    val scan = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let { raw ->
            runCatching { parsePairing(raw) }
                .onSuccess { scanned = it }
                .onFailure { vm.error = "This QR code doesn’t contain a valid pairing link." }
        }
    }
    scanned?.let { target ->
        AlertDialog(
            onDismissRequest = { scanned = null },
            title = { Text("Link this server?") },
            text = { Text(target.origin) },
            confirmButton = {
                TextButton(onClick = {
                    scanned = null
                    vm.connect(target.origin, target)
                }) { Text("Connect") }
            },
            dismissButton = { TextButton(onClick = { scanned = null }) { Text("Cancel") } },
        )
    }
    fun scanCode() {
        scan.launch(
            ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setBeepEnabled(false).setOrientationLocked(false)
                .setPrompt("Scan a p0code pairing code")
        )
    }
    val others = vm.saved.filter { !vm.connected || it != vm.origin }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        if (vm.connected) {
            ConnectedCard(vm, onRelay, onForget = { removing = vm.origin })
        } else {
            LinkHero({ scanCode() }, onDirect)
        }
        if (vm.connecting) {
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.secondaryContainer) {
                Row(
                    Modifier.fillMaxWidth().padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    Text("Talking to the machine…", style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
        if (others.isNotEmpty()) {
            SectionTitle(if (vm.connected) "Other machines" else "Saved machines")
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerLow) {
                Column {
                    others.forEachIndexed { index, host ->
                        SavedMachineRow(host, onConnect = { vm.connect(host) }, onForget = { removing = host })
                        if (index != others.lastIndex) {
                            HorizontalDivider(Modifier.padding(start = 68.dp))
                        }
                    }
                }
            }
        }
        if (!vm.connected) AccountCard(onAccount)
        SectionTitle("More ways to link")
        Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerLow) {
            Column {
                if (vm.connected) {
                    LinkMethod(
                        title = "Paste a pairing link",
                        detail = "Use a one-time link copied from Sharing & access.",
                        onClick = onDirect,
                    )
                    HorizontalDivider(Modifier.padding(start = 56.dp))
                }
                LinkMethod(
                    title = "Relay host and pairing code",
                    detail = "For a machine behind your own HTTPS relay.",
                    onClick = onManual,
                )
            }
        }
        Text(
            "Pairing grants this phone access to the machine. Revoke it any time from Sharing & access on the host.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(8.dp))
    }

    removing?.let { host ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text("Forget machine?") },
            text = { Text("Remove $host from this phone. You can revoke its session on the host.") },
            confirmButton = {
                TextButton(onClick = {
                    if (vm.connected && host == vm.origin) vm.disconnect()
                    vm.forget(host)
                    removing = null
                }) { Text("Forget") }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun LinkHero(scanCode: () -> Unit, onDirect: () -> Unit) {
    Surface(shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.primaryContainer) {
        Column(Modifier.fillMaxWidth().padding(22.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.surface, modifier = Modifier.size(56.dp)) {
                Image(
                    painterResource(R.drawable.mark),
                    null,
                    Modifier.fillMaxSize().clip(CircleShape),
                    contentScale = ContentScale.Crop,
                )
            }
            Text("Link a machine", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
            Text(
                "Open Sharing & access on your computer, then scan its QR code or bring its pairing link here.",
                style = MaterialTheme.typography.bodyMedium,
            )
            Button(onClick = scanCode, modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Icon(Icons.Default.Share, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Scan QR code")
            }
            FilledTonalButton(onClick = onDirect, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Icon(Icons.Default.Edit, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Paste a pairing link")
            }
        }
    }
}

@Composable
private fun ConnectedCard(vm: Workspace, onRelay: () -> Unit, onForget: () -> Unit) {
    Surface(shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Surface(shape = CircleShape, color = MaterialTheme.colorScheme.tertiary, modifier = Modifier.size(10.dp)) {}
                Text("Connected", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.tertiary)
            }
            Text(
                vm.machine.ifBlank { vm.origin.substringAfter("://") },
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                vm.origin,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                listOf(vm.projects.size to "project", vm.threads.size to "thread").joinToString(" · ") { (n, label) ->
                    "$n $label" + if (n == 1) "" else "s"
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (vm.selfRelay) {
                    FilledTonalButton(onClick = onRelay, modifier = Modifier.weight(1f)) {
                        Icon(Icons.Default.Settings, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Relay settings")
                    }
                }
                OutlinedButton(onClick = { vm.disconnect() }, modifier = Modifier.weight(1f)) {
                    Text("Disconnect")
                }
            }
            TextButton(onClick = onForget) {
                Text("Forget this machine", color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

@Composable
private fun SavedMachineRow(host: String, onConnect: () -> Unit, onForget: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onConnect).padding(start = 16.dp, top = 8.dp, bottom = 8.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Surface(shape = CircleShape, color = MaterialTheme.colorScheme.secondaryContainer, modifier = Modifier.size(40.dp)) {
            Box(contentAlignment = Alignment.Center) {
                Text(
                    host.substringAfter("://").firstOrNull()?.uppercase() ?: "?",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
        Column(Modifier.weight(1f)) {
            Text(
                host.substringAfter("://"),
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                "Saved session · tap to connect",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        IconButton(onClick = onForget) { Icon(Icons.Default.Delete, "Forget machine") }
    }
}

@Composable
private fun AccountCard(onAccount: () -> Unit) {
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Default.AccountCircle, null, tint = MaterialTheme.colorScheme.primary)
                Text("T3 Connect account", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            }
            Text(
                "Sign in with your account instead of a pairing code. This Android client is unofficial, so review the account page before approving.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            FilledTonalButton(onClick = onAccount) { Text("Sign in with T3 Connect") }
        }
    }
}

@Composable
private fun LinkMethod(title: String, detail: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Icon(
            Icons.AutoMirrored.Filled.ArrowForward,
            null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 2.dp))
}

@Composable
internal fun DirectLinkScreen(vm: Workspace, modifier: Modifier, onManual: () -> Unit) {
    var link by remember { mutableStateOf("") }
    val pairing = remember(link) { runCatching { parsePairing(link) }.getOrNull() }
    val scan = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let { link = it }
    }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Text("Paste a pairing link", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
        Text(
            "A pairing link carries the machine address and a one-time token. Copy it from Sharing & access on the host.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedTextField(
            link,
            { link = it },
            label = { Text("Pairing link") },
            modifier = Modifier.fillMaxWidth(),
            minLines = 2,
            maxLines = 4,
            visualTransformation = PasswordVisualTransformation(),
            shape = MaterialTheme.shapes.large,
            isError = link.isNotBlank() && pairing == null,
            supportingText = {
                Text(
                    when {
                        pairing != null -> "Connects to " + pairing.origin
                        link.isNotBlank() -> "Check the HTTPS address and pairing token."
                        else -> "Looks like https://machine.example/pair#token=…"
                    }
                )
            },
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = {
                    scan.launch(
                        ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                            .setBeepEnabled(false).setOrientationLocked(false)
                            .setPrompt("Scan a p0code pairing code")
                    )
                },
                modifier = Modifier.weight(1f).heightIn(min = 50.dp),
            ) {
                Icon(Icons.Default.Share, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Scan")
            }
            Button(
                onClick = {
                    val target = pairing
                    if (target != null) vm.connect(target.origin, target)
                    else vm.error = "That isn't a valid pairing link."
                },
                enabled = pairing != null && !vm.connecting,
                modifier = Modifier.weight(1f).heightIn(min = 50.dp),
            ) {
                if (vm.connecting) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Text("Connect")
            }
        }
        if (vm.connecting) {
            Text("Approving with the host…", style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        TextButton(onClick = onManual) { Text("Use a relay host and pairing code instead") }
        Text(
            "Only HTTPS links are accepted, plus loopback for local testing. Stored sessions are encrypted with Android Keystore.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(8.dp))
    }
}

@Composable
internal fun ManualLinkScreen(vm: Workspace, modifier: Modifier, onDirect: () -> Unit) {
    var host by rememberSaveable { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    val hostValid = validHttpsOrigin(host)
    val pairing = remember(host, code) {
        if (!hostValid || code.isBlank()) null
        else runCatching { manualPairing(host.trim(), code.trim()) }.getOrNull()
    }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Text("Relay and pairing code", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
        Text(
            "Enter the machine’s public HTTPS address on your relay and its pairing code from Sharing & access.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedTextField(
            host,
            { host = it },
            label = { Text("Machine HTTPS address") },
            placeholder = { Text("https://desk.relay.example") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            shape = MaterialTheme.shapes.large,
            isError = host.isNotBlank() && !hostValid,
            supportingText = {
                Text(
                    when {
                        host.isBlank() -> "No path, query or trailing credentials."
                        hostValid -> "Will connect through this address."
                        else -> "Enter an HTTPS origin such as https://desk.relay.example."
                    }
                )
            },
        )
        OutlinedTextField(
            code,
            { code = it },
            label = { Text("Pairing code") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            shape = MaterialTheme.shapes.large,
            visualTransformation = PasswordVisualTransformation(),
            supportingText = { Text("Create a code on the host under Sharing & access.") },
        )
        Button(
            onClick = {
                if (pairing != null) vm.connect(pairing.origin, pairing)
                else vm.error = "Check the HTTPS address and pairing code."
            },
            enabled = pairing != null && !vm.connecting,
            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
        ) {
            if (vm.connecting) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(10.dp))
                Text("Connecting…")
            } else {
                Text("Connect")
            }
        }
        TextButton(onClick = onDirect) { Text("Use a QR code or pairing link instead") }
        Text(
            "A relay host must already be linked to the machine. The code is single use and grants the access level shown on the host.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(8.dp))
    }
}

@Composable
internal fun RelayScreen(vm: Workspace, modifier: Modifier) {
    var relayUrl by rememberSaveable { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var confirmingUnlink by remember { mutableStateOf(false) }
    val urlValid = validHttpsOrigin(relayUrl)
    LaunchedEffect(Unit) { vm.refreshRelay() }
    LaunchedEffect(vm.relay?.linked) {
        if (vm.relay?.linked == true) token = ""
    }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("Self-hosted relay", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
        Text(
            "A relay gives this machine a stable HTTPS address without opening a port. Link it with an enrollment token from your relay.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (!vm.selfRelay) {
            NoticeCard("This host doesn't offer relay settings.")
        } else if (vm.relayDenied) {
            NoticeCard("This sign-in can't manage the relay. Ask the host owner for relay management access.")
        } else {
            when {
                vm.relayLoading && vm.relay == null -> Surface(
                    shape = MaterialTheme.shapes.large,
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(20.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                        Text("Reading relay status…")
                    }
                }
                vm.relay == null && vm.relayNotice.isNotBlank() -> {
                    NoticeCard("Relay status is unavailable.")
                    TextButton(onClick = vm::refreshRelay) { Text("Try again") }
                }
                vm.relay == null -> Surface(
                    shape = MaterialTheme.shapes.large,
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(20.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                        Text("Reading relay status…")
                    }
                }
                vm.relay?.linked == true -> {
                    RelayStatusCard(vm, onUnlink = { confirmingUnlink = true })
                }
                else -> {
                    RelayLinkForm(
                        relayUrl, { relayUrl = it },
                        token, { token = it },
                        valid = urlValid,
                        enabled = urlValid && token.isNotBlank() && !vm.relayBusy,
                        busy = vm.relayBusy,
                        link = { vm.linkRelay(relayUrl, token) },
                    )
                }
            }
            if (vm.relayNotice.isNotBlank()) {
                Text(
                    vm.relayNotice,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Spacer(Modifier.height(8.dp))
    }

    if (confirmingUnlink) {
        AlertDialog(
            onDismissRequest = { confirmingUnlink = false },
            title = { Text("Unlink relay?") },
            text = {
                Text("This machine stops using the relay and its public links stop working until you link it again.")
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.unlinkRelay()
                    confirmingUnlink = false
                }) { Text("Unlink", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmingUnlink = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun RelayStatusCard(vm: Workspace, onUnlink: () -> Unit) {
    val relay = vm.relay ?: return
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Surface(
                    shape = CircleShape,
                    color = if (relay.connected) MaterialTheme.colorScheme.tertiary
                    else MaterialTheme.colorScheme.error,
                    modifier = Modifier.size(10.dp),
                ) {}
                Text(
                    if (relay.connected) "Relay connected" else "Relay reconnecting",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            SelectionContainer {
                Text(
                    relay.publicOrigin.ifBlank { relay.relayUrl },
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                )
            }
            Text(
                certificateLabel(relay.certificate),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (relay.relayUrl.isNotBlank()) {
                Text(
                    "Relay: " + relay.relayUrl,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (relay.problem.isNotBlank()) {
                Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.errorContainer) {
                    Text(relay.problem, Modifier.padding(12.dp), style = MaterialTheme.typography.bodySmall)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    onClick = vm::refreshRelay,
                    enabled = !vm.relayLoading && !vm.relayBusy,
                ) { Text(if (vm.relayLoading) "Refreshing…" else "Refresh") }
                TextButton(onClick = onUnlink, enabled = !vm.relayBusy) {
                    Text("Unlink relay", color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

@Composable
private fun RelayLinkForm(
    relayUrl: String,
    onRelayUrl: (String) -> Unit,
    token: String,
    onToken: (String) -> Unit,
    valid: Boolean,
    enabled: Boolean,
    busy: Boolean,
    link: () -> Unit,
) {
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Link this machine", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Text(
                "No relay is linked. The enrollment token comes from the relay you run.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                relayUrl,
                onRelayUrl,
                label = { Text("Relay HTTPS origin") },
                placeholder = { Text("https://relay.example") },
                singleLine = true,
                shape = MaterialTheme.shapes.large,
                modifier = Modifier.fillMaxWidth(),
                enabled = !busy,
                isError = relayUrl.isNotBlank() && !valid,
                supportingText = {
                    Text(
                        when {
                            relayUrl.isBlank() -> "Your relay's HTTPS origin."
                            valid -> "Ready to link."
                            else -> "Use an HTTPS origin without a path."
                        }
                    )
                },
            )
            OutlinedTextField(
                token,
                onToken,
                label = { Text("Enrollment token") },
                singleLine = true,
                shape = MaterialTheme.shapes.large,
                modifier = Modifier.fillMaxWidth(),
                enabled = !busy,
                visualTransformation = PasswordVisualTransformation(),
            )
            Button(
                onClick = link,
                enabled = enabled,
                modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
            ) {
                if (busy) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(10.dp))
                    Text("Linking…")
                } else {
                    Text("Link relay")
                }
            }
        }
    }
}

@Composable
private fun NoticeCard(text: String) {
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Row(
            Modifier.fillMaxWidth().padding(16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Icon(Icons.Default.Info, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

private fun validHttpsOrigin(text: String): Boolean = runCatching {
    val url = text.trim().toHttpUrl()
    url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
        url.encodedPath == "/" && url.query == null && url.fragment == null
}.getOrDefault(false)

private fun certificateLabel(value: String): String = when (value) {
    "ready" -> "Certificate ready"
    "pending" -> "Certificate pending"
    "error" -> "Certificate problem"
    else -> "Not linked"
}
