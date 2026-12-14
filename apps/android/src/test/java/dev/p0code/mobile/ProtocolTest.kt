package dev.p0code.mobile

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    @Test fun pairingFormats() {
        val direct = parsePairing("https://box.example:3773/pair#token=a%2Bb")
        assertEquals("https://box.example:3773", direct.origin)
        assertEquals("a+b", direct.token)
        val hosted = parsePairing("https://app.t3.codes/pair?host=https%3A%2F%2Fbox.example%2F#token=abc")
        assertEquals("https://box.example", hosted.origin)
        val deep = parsePairing("t3code://pair#pairingUrl=https%3A%2F%2Fbox.example%2Fpair%23token%3Dabc")
        assertEquals("abc", deep.token)
        assertEquals(hosted.origin, deep.origin)
    }

    @Test fun invalidPairing() {
        for (value in listOf("http://host/pair#token=x", "https://host/pair", "https://user@host/#token=x", "plain text")) {
            assertTrue(runCatching { parsePairing(value) }.isFailure)
        }
    }

    @Test fun shellFiltersAndOrdersChanges() {
        val inbox = Inbox()
        inbox.apply(JSONObject("""{"kind":"snapshot","snapshot":{"snapshotSequence":5,
            "threads":[{"id":"t"},{"id":"sub","lineage":{"relationshipToParent":"subagent"}}]}}"""))
        inbox.apply(JSONObject("""{"kind":"thread.removed","sequence":4,"threadId":"t"}"""))
        assertEquals(setOf("t"), inbox.threads.keys)
        inbox.apply(JSONObject("""{"kind":"thread.updated","sequence":6,"location":"archive","thread":{"id":"t"}}"""))
        assertTrue(inbox.threads.isEmpty())
    }

    @Test fun streamsReplaceTextAndHideRolledBackRuns() {
        val view = Transcript()
        view.apply(JSONObject("""{"kind":"snapshot","snapshotSequence":3,"projection":{"visibleTurnItems":[
            {"position":0,"item":{"type":"assistant_message","id":"m","runId":"r","text":"Hi"}}]}}"""))
        fun event(sequence: Int, type: String, payload: JSONObject) = view.apply(json(
            "kind" to "event", "sequence" to sequence, "event" to json("type" to type, "payload" to payload)))
        event(4, "turn-item.updated", json("type" to "assistant_message","id" to "m","runId" to "r","text" to "Hi!"))
        assertEquals("Hi!", view.visible().single().text)
        event(5, "run.updated", json("id" to "r","status" to "rolled_back"))
        assertTrue(view.visible().isEmpty())
        event(6, "turn-item.updated", json("type" to "approval_request","id" to "a","prompt" to "Write file?", "requestId" to "q"))
        assertTrue(view.visible().single().decisions.isEmpty())
        event(7, "runtime-request.updated", json("id" to "q", "status" to "pending"))
        assertEquals(listOf("decline", "accept"), view.visible().single().decisions)
        event(8, "runtime-request.updated", json("id" to "q", "status" to "completed"))
        assertTrue(view.visible().single().decisions.isEmpty())
    }
}
