package dev.p0code.connect

import com.nimbusds.jose.JWSObject
import com.nimbusds.jose.crypto.ECDSAVerifier
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class T3AccountTest {
    @Test fun cancellingSignInStopsTheActiveCall() = runBlocking {
        val started = CompletableDeferred<Call>()
        val release = java.util.concurrent.CountDownLatch(1)
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            started.complete(chain.call())
            release.await(5, java.util.concurrent.TimeUnit.SECONDS)
            throw java.io.IOException("cancelled")
        }.build()
        try {
            val pending = launch { T3Account(client).begin() }
            val call = withTimeout(3000) { started.await() }
            pending.cancelAndJoin()
            assertTrue(call.isCanceled())
        } finally {
            release.countDown()
        }
    }

    @Test fun manualAddress() {
        assertEquals("https://box.example:4433", manualPairing("box.example:4433/", "123").origin)
        for (invalid in listOf("http://box.example", "box.example/path", "user@box.example", "box.example?token=x",
            "box.example#token=x", "https://")) {
            assertTrue(runCatching { manualPairing(invalid, "123") }.isFailure)
        }
        assertTrue(runCatching { manualPairing("box.example", " ") }.isFailure)
    }

    @Test fun rejectUntrustedSignInPages() = runBlocking {
        for (target in listOf("https://t3.codes.example/", "http://app.t3.codes/", "https://user@app.t3.codes/")) {
            val account = T3Account(OkHttpClient.Builder().addInterceptor { chain ->
                val reply = json("user_code" to "display", "device_code" to "code",
                    "verification_uri_complete" to target, "expires_in" to 60)
                Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(200).message("OK").body(reply.toString().toResponseBody()).build()
            }.build())
            assertTrue(runCatching { account.begin() }.exceptionOrNull() is IllegalArgumentException)
        }
    }

    private fun pollingAccount(reply: () -> Pair<Int, String>) = T3Account(
        OkHttpClient.Builder().addInterceptor { chain ->
            val (status, body) = if (chain.request().url.encodedPath == "/oauth/token") reply()
                else 200 to """{"environments":[]}"""
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(status).message("test").body(body.toResponseBody()).build()
        }.build()
    )

    @Test fun transientFailuresKeepTheSameSignIn() = runBlocking {
        var calls = 0
        val account = pollingAccount {
            when (++calls) {
                1 -> throw java.io.IOException("network changed")
                2 -> 503 to "unavailable"
                3 -> 200 to "malformed"
                4 -> 400 to """{"error":"authorization_pending"}"""
                else -> 200 to """{"access_token":"account"}"""
            }
        }
        assertTrue(account.signIn(DeviceCode("", "", "code", 1, 3000)).isEmpty())
        assertEquals(5, calls)
    }

    @Test fun denialStopsPollingAndSlowDownRespectsExpiry() = runBlocking {
        for (reason in listOf("access_denied", "slow_down")) {
            var calls = 0
            val account = pollingAccount { calls++; 400 to json("error" to reason).toString() }
            val error = runCatching { account.signIn(DeviceCode("", "", "code", 1, 500)) }.exceptionOrNull()
            assertTrue(error is IllegalStateException)
            assertEquals(reason == "slow_down", error?.message == "Expired")
            assertEquals(1, calls)
        }
    }

    @Test fun accountPairing() = runBlocking {
        val calls = mutableListOf<Request>()
        var descriptor = "different"
        val machine = json("environmentId" to "box", "label" to "Home",
            "endpoint" to json("httpBaseUrl" to "https://box.example"))
        val account = T3Account(OkHttpClient.Builder().addInterceptor { chain ->
            val req = chain.request()
            calls.add(req)
            val body = when (req.url.host + req.url.encodedPath) {
                "clerk.t3.codes/oauth/device_authorization" -> json("user_code" to "display", "device_code" to "code",
                    "verification_uri" to "https://app.t3.codes/verify", "expires_in" to 60)
                "clerk.t3.codes/oauth/token" -> json("access_token" to "account")
                "relay.t3.codes/v1/environments" -> {
                    assertEquals("Bearer account", req.header("Authorization"))
                    json("environments" to org.json.JSONArray()
                        .put(json("environmentId" to "bad"))
                        .put(json("environmentId" to "legacy", "endpoint" to json("httpBaseUrl" to "http://old.example")))
                        .put(machine))
                }
                "relay.t3.codes/v1/client/dpop-token" -> json("access_token" to "relay")
                "relay.t3.codes/v1/environments/box/connect" -> machine.put("credential", "bootstrap")
                "box.example/.well-known/t3/environment" -> json("environmentId" to descriptor)
                "box.example/oauth/token" -> json("access_token" to "host", "token_type" to "DPoP")
                "box.example/api/auth/pairing-token" -> {
                    assertEquals("DPoP host", req.header("Authorization"))
                    json("credential" to "pair")
                }
                else -> error("Unexpected request")
            }
            Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body(body.toString().toResponseBody()).build()
        }.build())
        val challenge = account.begin()
        val box = account.signIn(challenge).single()
        assertTrue(runCatching { account.pair(box) }.isFailure)
        assertEquals("/.well-known/t3/environment", calls.last().url.encodedPath)
        descriptor = "box"
        assertEquals("pair", account.pair(box).token)
        val keys = calls.mapNotNull { req ->
            if (req.url.host == "box.example") assertNotEquals("Bearer account", req.header("Authorization"))
            val signed = req.header("DPoP") ?: return@mapNotNull null
            val proof = JWSObject.parse(signed)
            val key = proof.header.jwk.toECKey()
            assertFalse(key.isPrivate)
            assertTrue(proof.verify(ECDSAVerifier(key)))
            val claims = JSONObject(proof.payload.toString())
            assertEquals(req.url.toString(), claims.getString("htu"))
            assertEquals(req.header("Authorization") != null, claims.has("ath"))
            key.computeThumbprint()
        }
        assertEquals(6, keys.size)
        assertEquals(1, keys.distinct().size)
    }

    @Test fun relayInvalidBearerRequiresPairingCodeAndPreservesSession() = runBlocking {
        val calls = mutableListOf<Request>()
        var dpopStatus = 401
        var dpopBody = json("_tag" to "RelayAuthInvalidError", "reason" to "invalid_bearer", "traceId" to "t-1")
        var connectStatus = 200
        val machine = json("environmentId" to "box", "label" to "Home",
            "endpoint" to json("httpBaseUrl" to "https://box.example"))
        val account = T3Account(OkHttpClient.Builder().addInterceptor { chain ->
            val req = chain.request()
            calls.add(req)
            val (status, body) = when (req.url.host + req.url.encodedPath) {
                "clerk.t3.codes/oauth/device_authorization" -> 200 to json("user_code" to "display",
                    "device_code" to "code", "verification_uri" to "https://app.t3.codes/verify", "expires_in" to 60)
                "clerk.t3.codes/oauth/token" -> 200 to json("access_token" to "account")
                "relay.t3.codes/v1/environments" -> 200 to json("environments" to org.json.JSONArray().put(machine))
                "relay.t3.codes/v1/client/dpop-token" -> dpopStatus to dpopBody
                "relay.t3.codes/v1/environments/box/connect" -> connectStatus to
                    if (connectStatus == 200) machine.put("credential", "bootstrap")
                    else json("_tag" to "RelayAuthInvalidError", "reason" to "invalid_bearer")
                "box.example/.well-known/t3/environment" -> 200 to json("environmentId" to "box")
                "box.example/oauth/token" -> 200 to json("access_token" to "host", "token_type" to "DPoP")
                "box.example/api/auth/pairing-token" -> 200 to json("credential" to "pair")
                else -> error("Unexpected request")
            }
            Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(status).message("test")
                .body(body.toString().toResponseBody()).build()
        }.build())
        val box = account.signIn(account.begin()).single()

        val rejected = runCatching { account.pair(box) }.exceptionOrNull()
        assertTrue(rejected is PairingCodeRequired)
        assertEquals("/v1/client/dpop-token", calls.last().url.encodedPath)

        // Different relay auth reasons stay generic failures instead of misreporting invalid_bearer.
        dpopBody = json("_tag" to "RelayAuthInvalidError", "reason" to "expired_token")
        assertTrue(runCatching { account.pair(box) }.exceptionOrNull() is IllegalStateException)

        // Same error on /connect is not a device OAuth /v1/client/dpop-token rejection.
        dpopStatus = 200
        dpopBody = json("access_token" to "relay")
        connectStatus = 401
        val connectError = runCatching { account.pair(box) }.exceptionOrNull()
        assertNotNull(connectError)
        assertFalse(connectError is PairingCodeRequired)

        // The account session survived rejection and still completes pairing once /v1/client/dpop-token succeeds.
        connectStatus = 200
        val paired = account.pair(box)
        assertEquals("https://box.example", paired.origin)
        assertEquals("pair", paired.token)
    }
}
