package dev.p0code.mobile

import androidx.compose.runtime.*
import org.json.JSONObject

/** One per socket. Stream ids, drafts and in-flight sends never cross machines. */
class OpenThreads {
    val search = mutableStateOf("")
    val projectFilter = mutableStateOf("")
    val settledExpanded = mutableStateOf(true)
    private class Tab(val stream: Int) {
        val transcript = Transcript()
        var messages by mutableStateOf(emptyList<Message>())
        var unread by mutableStateOf(false)
    }
    private val tabs = mutableStateMapOf<String, Tab>()
    private val streams = mutableMapOf<Int, String>()
    private val replies = mutableStateMapOf<String, String>()
    private val actions = mutableStateMapOf<Int, Action>()
    val ids = mutableStateListOf<String>()
    var selected by mutableStateOf("")
        private set
    val messages get() = tabs[selected]?.messages.orEmpty()
    fun unread(id: String) = tabs[id]?.unread == true
    fun draft(id: String) = replies[id].orEmpty()
    fun edit(id: String, text: String) {
        if (text.isEmpty()) replies.remove(id) else replies[id] = text
    }

    // Only retain in-memory reply text for a reconnect to the same paired host.
    fun repliesForReconnect() = replies.filterKeys { it.isNotEmpty() && !pending(it) }

    fun select(id: String, subscribe: (String) -> Int) {
        if (id.isNotEmpty() && id !in tabs) {
            val stream = subscribe(id)
            if (stream < 0) return
            tabs[id] = Tab(stream)
            streams[stream] = id
            ids.add(id)
        }
        tabs[id]?.unread = false
        selected = id
    }

    fun close(id: String): Int? {
        val tab = tabs.remove(id) ?: return null
        streams.remove(tab.stream)
        val index = ids.indexOf(id)
        ids.removeAt(index)
        if (selected == id) {
            selected = ids.getOrNull(index) ?: ids.lastOrNull().orEmpty()
            tabs[selected]?.unread = false
        }
        return tab.stream
    }

    fun streamOwner(stream: Int) = streams[stream]

    fun receive(stream: Int, values: List<JSONObject>) {
        val id = streams[stream] ?: return
        val tab = tabs[id] ?: return
        values.forEach(tab.transcript::apply)
        val messages = tab.transcript.visible()
        if (selected != id && messages != tab.messages && values.any { it.string("kind") == "event" }) {
            tab.unread = true
        }
        tab.messages = messages
    }

    data class Action(val owner: String, val kind: String, val submitted: String)
    fun pending(id: String) = actions.values.any { it.owner == id }
    fun busy() = actions.isNotEmpty()
    fun track(request: Int, kind: String) {
        if (request >= 0) actions[request] = Action(selected, kind, draft(selected))
    }
    fun finish(request: Int, success: Boolean): Action? {
        val action = actions.remove(request) ?: return null
        if (success && action.kind != "respond" && draft(action.owner) == action.submitted) {
            edit(action.owner, "")
        }
        return action
    }
}
