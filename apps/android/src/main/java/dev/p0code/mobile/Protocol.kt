package dev.p0code.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

fun json(vararg fields: Pair<String, Any>) = JSONObject().apply {
    fields.forEach { (key, value) -> put(key, value) }
}

fun JSONObject.string(key: String) = if (isNull(key)) "" else optString(key)
fun JSONObject.rows(key: String): List<JSONObject> {
    val array = optJSONArray(key) ?: return emptyList()
    return List(array.length()) { array.getJSONObject(it) }
}
fun uuid() = UUID.randomUUID().toString()

data class Model(val instance: String, val slug: String, val label: String)
data class Project(val id: String, val title: String)
data class ThreadRow(val id: String, val project: String, val title: String, val status: String,
                     val updated: String, val model: String, val preview: String,
                     val pinned: Boolean = false, val settled: Boolean = false, val needsInput: Boolean = false)
data class Message(val id: String, val type: String, val text: String, val run: String,
                   val request: String = "", val decisions: List<String> = emptyList())

fun models(config: JSONObject) = config.rows("providers").filter { it.optBoolean("enabled") }
    .flatMap { provider ->
        provider.rows("models").map { model ->
            val instance = provider.getString("instanceId")
            val slug = model.getString("slug")
            val account = provider.string("displayName").ifBlank { instance }
            Model(instance, slug, "$account · " + model.string("name").ifBlank { slug })
        }
    }

class Inbox {
    val projects = mutableMapOf<String, Project>()
    val threads = mutableMapOf<String, ThreadRow>()
    private var sequence = -1L

    private fun project(p: JSONObject) {
        val id = p.getString("id")
        if (!p.isNull("archivedAt")) projects.remove(id)
        else projects[id] = Project(id, p.string("title"))
    }

    private fun thread(t: JSONObject) {
        val id = t.getString("id")
        val lineage = t.optJSONObject("lineage")
        if (!t.isNull("archivedAt") || !t.isNull("deletedAt") ||
            lineage?.string("relationshipToParent") == "subagent" ||
            lineage?.optBoolean("sideChat") == true || lineage?.optBoolean("workflowStep") == true) {
            threads.remove(id)
            return
        }
        threads[id] = ThreadRow(id, t.string("projectId"), t.string("title").ifBlank { "Untitled thread" },
            t.string("status"), t.string("updatedAt"), t.optJSONObject("modelSelection")?.string("model").orEmpty(),
            t.optJSONObject("latestVisibleMessage")?.string("text").orEmpty().take(180),
            !t.isNull("pinnedAt"), t.string("settledOverride") == "settled",
            !t.isNull("pendingRuntimeRequest") || t.optBoolean("hasActionableProposedPlan"))
    }

    fun apply(item: JSONObject) {
        if (item.string("kind") == "snapshot") {
            val snapshot = item.getJSONObject("snapshot")
            if (item.isNull("resolvedRoots") && item.isNull("resolvedRepositoryIdentityRoots")) {
                projects.clear()
                threads.clear()
                sequence = snapshot.optLong("snapshotSequence")
                snapshot.rows("threads").forEach(::thread)
            }
            snapshot.rows("projects").forEach(::project)
            return
        }
        val next = item.optLong("sequence", -1)
        if (next <= sequence) return
        sequence = next
        when (item.string("kind")) {
            "thread.updated" -> {
                val value = item.getJSONObject("thread")
                if (item.string("location") == "archive") threads.remove(value.getString("id"))
                else thread(value)
            }
            "thread.removed" -> threads.remove(item.string("threadId"))
            "project.updated" -> project(item.getJSONObject("project"))
            "project.removed" -> projects.remove(item.string("projectId"))
        }
    }
}

class Transcript {
    private val items = linkedMapOf<String, Message>()
    private val rolledBack = mutableSetOf<String>()
    private var sequence = -1L
    private val pending = mutableSetOf<String>()
    fun visible() = items.values.filter { it.run !in rolledBack && it.text.isNotBlank() }.map {
        if (it.request in pending) it else it.copy(decisions = emptyList())
    }

    private fun requestStatus(value: JSONObject) {
        val id = value.string("id")
        if (value.string("status") == "pending") pending.add(id) else pending.remove(id)
    }

    private fun runStatus(run: JSONObject) {
        if (run.string("status") == "rolled_back") rolledBack.add(run.string("id"))
    }

    private fun update(item: JSONObject) {
        val type = item.string("type")
        val content = when (type) {
            "user_message", "assistant_message" -> item.string("text")
            "approval_request" -> item.string("prompt").ifBlank { item.string("reason") }.ifBlank { "Review this request on the host." }
            "reasoning" -> return
            else -> item.string("title").ifBlank { item.string("message") }.take(300)
        }
        val id = item.getString("id")
        val decisions = if (type == "approval_request" && item.string("prompt").isNotBlank()) {
            val options = item.rows("options")
            if (options.isEmpty()) listOf("decline", "accept") else options
                .filter { it.string("warning").isEmpty() }.map { it.string("decision") }
                .filter { it == "accept" || it == "decline" }
        } else emptyList()
        items[id] = Message(id, type, content, item.string("runId"), item.string("requestId"), decisions)
    }

    fun apply(item: JSONObject) {
        when (item.string("kind")) {
            "snapshot" -> {
                val projection = item.getJSONObject("projection")
                sequence = item.optLong("snapshotSequence")
                items.clear()
                rolledBack.clear()
                pending.clear()
                projection.rows("runtimeRequests").forEach(::requestStatus)
                projection.rows("runs").forEach(::runStatus)
                projection.rows("visibleTurnItems").sortedBy { it.optInt("position") }
                    .forEach { update(it.getJSONObject("item")) }
            }
            "event" -> {
                val next = item.getLong("sequence")
                if (next <= sequence) return
                sequence = next
                val event = item.getJSONObject("event")
                when (event.string("type")) {
                    "turn-item.updated" -> update(event.getJSONObject("payload"))
                    "runtime-request.updated" -> requestStatus(event.getJSONObject("payload"))
                    "run.updated" -> runStatus(event.getJSONObject("payload"))
                }
            }
        }
    }
}

fun launchPayload(project: String, model: Model, text: String) = json(
    "commandId" to uuid(), "threadId" to uuid(), "projectId" to project,
    "creationSource" to "mobile", "title" to text.take(80), "generateTitle" to true,
    "modelSelection" to json("instanceId" to model.instance, "model" to model.slug),
    "runtimeMode" to "approval-required", "interactionMode" to "default",
    "workspaceStrategy" to json("type" to "root"),
    "initialMessage" to json("messageId" to uuid(), "text" to text, "attachments" to JSONArray())
)

fun sendPayload(thread: String, text: String) = json(
    "type" to "message.dispatch", "commandId" to uuid(), "threadId" to thread,
    "createdBy" to "user", "creationSource" to "mobile", "messageId" to uuid(),
    "text" to text, "attachments" to JSONArray(), "deliveryIntent" to "auto",
    "dispatchMode" to json("type" to "start_immediately")
)

val ThreadRow.section: String get() = when {
    needsInput -> "Needs attention"
    pinned -> "Pinned"
    status in listOf("queued", "preparing", "starting", "running", "waiting") -> "Working"
    settled -> "Settled"
    else -> "Active"
}
