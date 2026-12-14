package dev.p0code.mobile

import org.junit.Assert.*
import org.junit.Test

class RelayTest {
    @Test fun unlinkReturnsNoStatus() {
        val exit = json("_tag" to "Success")
        assertEquals(RelayView(), relayResult("unlink", exit))
        assertTrue(runCatching { relayResult("link", exit) }.isFailure)
    }

    @Test fun linkAndStatusReturnPublicOrigin() {
        val value = json("linked" to true, "connected" to true, "publicOrigin" to "https://home.example",
            "certificate" to "ready")
        for (method in listOf("link", "status")) {
            val result = relayResult(method, json("_tag" to "Success", "value" to value))
            assertTrue(result.connected && result.linked)
            assertEquals("https://home.example", result.publicOrigin)
        }
    }
}
