package dev.p0code.mobile

import android.app.Application
import androidx.compose.runtime.*
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import okhttp3.*
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class RelayView(
    val linked: Boolean = false,
    val connected: Boolean = false,
    val slug: String = "",
    val relayUrl: String = "",
    val publicOrigin: String = "",
    val certificate: String = "unlinked",
    val problem: String = "",
)

class Workspace(app: Application) : AndroidViewModel(app) {
    private val machines = Machines(app)
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).pingInterval(15, TimeUnit.SECONDS).build()
    var saved by mutableStateOf(machines.list())
        private set
    var origin by mutableStateOf("")
        private set
    var connecting by mutableStateOf(false)
        private set
    var connected by mutableStateOf(false)
        private set
    var error by mutableStateOf("")
    var projects by mutableStateOf(listOf<Project>())
    var threads by mutableStateOf(listOf<ThreadRow>())
    var catalog by mutableStateOf(listOf<Model>())
    var thread by mutableStateOf("")
        private set
    var messages by mutableStateOf(listOf<Message>())
    var pending by mutableStateOf(false)
    private var homeDraft by mutableStateOf("")
    private var reply by mutableStateOf("")
    var draft: String
        get() = if (thread.isEmpty()) homeDraft else reply
        set(value) {
            if (thread.isEmpty()) homeDraft = value else reply = value
        }
    var creating by mutableStateOf(false)
    var project by mutableStateOf<Project?>(null)
    var model by mutableStateOf<Model?>(null)

    /** The host's own name from server.getConfig, once it arrives. */
    var machine by mutableStateOf("")
        private set
    /** The host advertises `capabilities.selfRelay`. */
    var selfRelay by mutableStateOf(false)
        private set
    var relay by mutableStateOf<RelayView?>(null)
        private set
    var relayLoading by mutableStateOf(false)
        private set
    var relayBusy by mutableStateOf(false)
        private set
    /** The host refused relay management because this session lacks relay:write. */
    var relayDenied by mutableStateOf(false)
        private set
    var relayNotice by mutableStateOf("")
        private set

    private var socket: WebSocket? = null
    private var connection: Job? = null
    private var inbox = Inbox()
    private var transcript = Transcript()
    private var nextId = 1
    private var shellId = -1
    private var configId = -1
    private var transcriptId = -1
    private var actionId = -1
    private var relayId = -1
    private var action = ""
    private var relayAction = ""
    private var heartbeat: Job? = null

    fun forget(host: String) {
        machines.forget(host)
        saved = machines.list()
    }

    fun disconnect(keepDraft: Boolean = false) {
        connection?.cancel()
        heartbeat?.cancel()
        socket?.cancel()
        socket = null
        connected = false
        connecting = false
        pending = false
        thread = ""
        origin = ""
        error = ""
        projects = emptyList()
        threads = emptyList()
        messages = emptyList()
        catalog = emptyList()
        reply = ""
        if (!keepDraft) homeDraft = ""
        creating = false
        project = null
        model = null
        inbox = Inbox()
        transcript = Transcript()
        machine = ""
        selfRelay = false
        relay = null
        relayLoading = false
        relayBusy = false
        relayDenied = false
        relayNotice = ""
        relayAction = ""
        relayId = -1
    }

    fun connect(host: String, pairing: Pairing? = null) {
        disconnect(keepDraft = true)
        connecting = true
        connection = viewModelScope.launch {
            try {
                val token = withContext(Dispatchers.IO) {
                    if (pairing == null) machines.read(host) else exchange(http, pairing)
                }
                if (pairing != null) {
                    machines.save(host, token)
                    saved = machines.list()
                }
                origin = host
                val request = Request.Builder()
                    .url("$host/ws?orchestrationProtocol=2&frameParts=1&clientSurface=mobile&clientDeviceType=mobile&connectionMethod=direct")
                    .header("Authorization", "Bearer $token").build()
                socket = http.newWebSocket(request, Listener())
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                connecting = false
                error = "Could not pair. Check the address, approve the device on your host and try a fresh link."
            }
        }
    }

    private fun request(method: String, payload: JSONObject = JSONObject()): Int {
        val id = nextId++
        val frame = json("_tag" to "Request", "id" to id, "tag" to method,
            "payload" to payload, "headers" to JSONArray())
        if (socket?.send(frame.toString()) != true) lost()
        return id
    }

    fun open(id: String) {
        if (transcriptId >= 0) socket?.send(json("_tag" to "Interrupt", "requestId" to transcriptId,
            "interruptors" to JSONArray()).toString())
        thread = id
        transcript = Transcript()
        messages = emptyList()
        reply = ""
        creating = false
        transcriptId = if (id.isEmpty()) -1 else request("orchestration.subscribeThread",
            json("threadId" to id, "requestCompletionMarker" to true))
    }

    fun respond(message: Message, decision: String) {
        if (pending || !connected || decision !in message.decisions) return
        action = "respond"
        pending = true
        actionId = request("orchestration.dispatchCommand", json(
            "type" to "runtime-request.respond", "commandId" to uuid(),
            "threadId" to thread, "requestId" to message.request, "decision" to decision))
    }

    fun submit() {
        val text = draft.trim()
        if (text.isEmpty() || pending || !connected) return
        val payload = if (creating) {
            launchPayload(project?.id ?: return, model ?: return, text)
        } else {
            if (thread.isEmpty()) return
            sendPayload(thread, text)
        }
        action = if (creating) "launchThread" else "dispatchCommand"
        pending = true
        actionId = request("orchestration.$action", payload)
    }

    fun refreshRelay() {
        if (!connected || !selfRelay || relayLoading || relayBusy) return
        relayLoading = true
        relayAction = "status"
        relayNotice = ""
        relayId = request("relay.status")
    }

    fun linkRelay(relayUrl: String, token: String) {
        if (!connected || !selfRelay || relayLoading || relayBusy) return
        val url = relayUrl.trim()
        val credential = token.trim()
        if (url.isEmpty() || credential.isEmpty()) return
        relayBusy = true
        relayAction = "link"
        relayNotice = ""
        relayId = request("relay.link", json("relayUrl" to url, "token" to credential))
    }

    fun unlinkRelay() {
        if (!connected || !selfRelay || relayLoading || relayBusy) return
        relayBusy = true
        relayAction = "unlink"
        relayNotice = ""
        relayId = request("relay.unlink")
    }

    private fun lost(reason: String = "Connection lost. Reconnect to refresh your threads.") {
        val uncertain = pending
        disconnect(keepDraft = true)
        error = if (uncertain) "Connection lost. Check the thread before sending again." else reason
    }

    private fun receive(frame: JSONObject) {
        val id = frame.optInt("requestId", -1)
        when (frame.string("_tag")) {
            "Chunk" -> {
                val values = frame.rows("values")
                if (id == shellId) {
                    values.forEach(inbox::apply)
                    projects = inbox.projects.values.sortedBy { it.title.lowercase() }
                    threads = inbox.threads.values.sortedByDescending { it.updated }
                    connecting = false
                    connected = true
                    if (selfRelay && relay == null) refreshRelay()
                } else if (id == transcriptId) {
                    values.forEach(transcript::apply)
                    messages = transcript.visible()
                }
                socket?.send(json("_tag" to "Ack", "requestId" to id).toString())
            }
            "Exit" -> {
                val exit = frame.getJSONObject("exit")
                val ok = exit.string("_tag") == "Success"
                when (id) {
                    shellId -> lost("Cannot load this machine. Check access or pair again.")
                    transcriptId -> { open(""); error = "This thread is unavailable." }
                    configId -> if (ok) {
                        val config = exit.getJSONObject("value")
                        catalog = models(config)
                        val environment = config.optJSONObject("environment")
                        machine = environment?.string("label").orEmpty()
                        selfRelay = environment?.optJSONObject("capabilities")?.optBoolean("selfRelay") == true
                        if (selfRelay) refreshRelay()
                    }
                    relayId -> {
                        val action = relayAction
                        relayAction = ""
                        relayLoading = false
                        relayBusy = false
                        if (ok) {
                            relay = relayResult(action, exit)
                            relayDenied = false
                            relayNotice = when (action) {
                                "link" -> "Relay linked."
                                "unlink" -> "Relay unlinked."
                                else -> relay?.problem.orEmpty()
                            }
                        } else {
                            relayDenied = requiresRelayScope(exit)
                            relayNotice = if (relayDenied) {
                                "This sign-in can't manage the relay. Pair again with full access."
                            } else failureMessage(exit)
                        }
                    }
                    actionId -> {
                        pending = false
                        if (!ok) error = "Request declined. Check access and the selected model."
                        else {
                            if (action != "respond") draft = ""
                            if (action == "launchThread") open(exit.getJSONObject("value").getString("threadId"))
                        }
                    }
                }
            }
            "Defect" -> lost()
        }
    }

    private inner class Listener : WebSocketListener() {
        private val parts = StringBuilder()
        private fun dispatch(webSocket: WebSocket, block: () -> Unit) {
            viewModelScope.launch {
                if (webSocket !== socket) return@launch
                try { block() } catch (_: Exception) { lost("Unexpected server response. Check the host version.") }
            }
        }
        override fun onOpen(webSocket: WebSocket, response: Response) = dispatch(webSocket) {
            viewModelScope.launch {
                delay(30000)
                if (socket === webSocket && connecting) lost("The machine did not respond. Try connecting again.")
            }
            shellId = request("orchestration.subscribeShell", json("requestCompletionMarker" to true))
            configId = request("server.getConfig")
            heartbeat = viewModelScope.launch {
                while (isActive) {
                    delay(5000)
                    webSocket.send("""{"_tag":"Ping"}""")
                }
            }
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
            if (parts.length + text.length > 32 * 1024 * 1024) {
                dispatch(webSocket) { lost("This thread is too large for this device.") }
                return
            }
            if (text.startsWith('\u001e')) {
                parts.append(text.substring(1))
                return
            }
            val raw = if (parts.isEmpty()) text else parts.append(text).toString().also { parts.clear() }
            val frame = runCatching { JSONObject(raw) }.getOrNull()
            dispatch(webSocket) { receive(requireNotNull(frame)) }
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = dispatch(webSocket) { lost() }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = dispatch(webSocket) {
            if (response?.code == 401) lost("Session expired. Pair with a new link.") else lost()
        }
    }

    override fun onCleared() {
        socket?.cancel()
        http.connectionPool.evictAll()
    }
}

private fun relayView(value: JSONObject) = RelayView(
    linked = value.optBoolean("linked"),
    connected = value.optBoolean("connected"),
    slug = value.string("slug"),
    relayUrl = value.string("relayUrl"),
    publicOrigin = value.string("publicOrigin"),
    certificate = value.string("certificate").ifBlank { "unlinked" },
    problem = value.string("problem"),
)

private fun causeErrors(exit: JSONObject): List<JSONObject> {
    val cause = exit.optJSONArray("cause") ?: return emptyList()
    return List(cause.length()) { index ->
        cause.optJSONObject(index)?.optJSONObject("error")
    }.filterNotNull()
}

private fun requiresRelayScope(exit: JSONObject) = causeErrors(exit).any {
    it.string("_tag") == "EnvironmentAuthorizationError" || it.string("requiredScope").isNotEmpty()
}

private fun failureMessage(exit: JSONObject): String {
    val message = causeErrors(exit).firstOrNull()?.string("message").orEmpty()
    return message.ifBlank { "The host refused this request. Check access and try again." }
}

// relay.unlink has a void result. Only link and status return a SelfRelayStatus.
internal fun relayResult(action: String, exit: JSONObject): RelayView =
    if (action == "unlink") RelayView() else relayView(exit.getJSONObject("value"))
