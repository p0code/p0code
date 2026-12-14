package dev.p0code.mobile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun T3ConnectScreen(vm: Workspace, modifier: Modifier, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    val browser = LocalUriHandler.current
    val account = remember { T3Account() }
    var code by remember { mutableStateOf<DeviceCode?>(null) }
    var machines by remember { mutableStateOf<List<T3Machine>?>(null) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf("") }
    BackHandler(onBack = onBack)

    fun runStep(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        problem = ""
        scope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: ApprovalPending) {
                problem = "Approve this phone on the server, then tap the server again."
            } catch (_: Exception) {
                problem = if (machines == null) "Couldn’t finish sign-in. Check your connection and try again."
                    else "Couldn’t pair. Check that the server is online and still linked to this account."
            } finally {
                code = null
                busy = false
            }
        }
    }

    Column(modifier.verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Unofficial T3 Connect", style = MaterialTheme.typography.headlineSmall)
        Text("Find servers linked to your T3 account. Sign-in uses Clerk. Traffic through T3 or Cloudflare may be visible to those services. This connection isn’t end-to-end encrypted.")
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (problem.isNotEmpty()) Text(problem, color = MaterialTheme.colorScheme.error)
        code?.let { current ->
            Text("Confirm this code in your browser, then return here.")
            SelectionContainer { Text(current.display, style = MaterialTheme.typography.headlineMedium) }
            Button(onClick = {
                runCatching { browser.openUri(current.link) }.onFailure { problem = "Couldn’t open a browser." }
            }) { Text("Open T3 sign-in") }
        }
        machines?.let { list ->
            if (list.isEmpty()) Text("No linked servers. Enable T3 Connect on your computer first.")
            else Text("Choose a server", style = MaterialTheme.typography.titleMedium)
            list.forEach { machine ->
                OutlinedCard(enabled = !busy, onClick = {
                    runStep {
                        val pairing = account.pair(machine)
                        vm.connect(pairing.origin, pairing)
                    }
                }, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp)) {
                        Text(machine.label, style = MaterialTheme.typography.titleMedium)
                        Text(machine.origin, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
        if (!busy) Button(onClick = {
            runStep {
                machines = null
                val challenge = account.begin()
                code = challenge
                machines = account.signIn(challenge)
            }
        }) { Text(if (machines == null) "Continue with T3" else "Sign in again") }
        TextButton(onClick = onBack) { Text("Back to server options") }
    }
}
