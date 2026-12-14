package dev.p0code.mobile

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class OpenThreadsTest {
    private fun event(text: String, sequence: Long = 1) = JSONObject("""{"kind":"event","sequence":$sequence,
        "event":{"type":"turn-item.updated","payload":{"type":"assistant_message","id":"m","text":"$text"}}}""")

    @Test fun streamsAndDraftsStayWithTheirThread() {
        val tabs = OpenThreads()
        tabs.edit("", "new prompt")
        tabs.select("a") { 10 }
        tabs.edit("a", "alpha")
        tabs.select("b") { 20 }
        tabs.edit("b", "beta")
        tabs.receive(20, listOf(event("B")))
        tabs.receive(10, listOf(event("A")))
        assertTrue(tabs.unread("a"))
        assertEquals("B", tabs.messages.single().text)
        tabs.select("a") { error("duplicate subscription") }
        assertEquals("A", tabs.messages.single().text)
        assertFalse(tabs.unread("a"))
        assertEquals("alpha", tabs.draft(tabs.selected))
        assertEquals(10, tabs.close("a"))
        assertEquals("b", tabs.selected)
        assertEquals("beta", tabs.draft(tabs.selected))
        tabs.receive(10, listOf(event("late", 2)))
        assertEquals("B", tabs.messages.single().text)
        tabs.select("a") { 30 }
        assertTrue(tabs.messages.isEmpty())
        assertEquals("alpha", tabs.draft("a"))
        assertEquals("new prompt", tabs.draft(""))
    }

    @Test fun acknowledgementsDoNotClearOtherDrafts() {
        val tabs = OpenThreads()
        tabs.select("a") { 1 }
        tabs.edit("a", "first")
        tabs.track(3, "dispatchCommand")
        tabs.select("b") { 2 }
        assertFalse(tabs.pending("b"))
        tabs.edit("b", "second")
        tabs.track(4, "dispatchCommand")
        tabs.finish(3, true)
        assertEquals("", tabs.draft("a"))
        assertTrue(tabs.pending("b"))
        tabs.finish(4, false)
        assertEquals("second", tabs.draft("b"))
        tabs.track(5, "respond")
        tabs.finish(5, true)
        assertEquals("second", tabs.draft("b"))
    }

    @Test fun projectMetadataDoesNotWipeTheInbox() {
        val inbox = Inbox()
        inbox.apply(JSONObject("""{"kind":"snapshot","snapshot":{"snapshotSequence":2,"threads":[
          {"id":"one","settledOverride":"settled"},{"id":"two","status":"running"},
          {"id":"three","pendingRuntimeRequest":{"id":"request"}},{"id":"four","pinnedAt":"yesterday"}]}}"""))
        inbox.apply(JSONObject("""{"kind":"snapshot","resolvedRepositoryIdentityRoots":["root"],
          "snapshot":{"snapshotSequence":2,"threads":[],"projects":[{"id":"p","title":"Demo"}]}}"""))
        assertEquals(listOf("Settled","Working","Needs attention","Pinned"), inbox.threads.values.map { it.section })
        assertEquals("Demo", inbox.projects["p"]?.title)
    }
}
