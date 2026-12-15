package dev.p0code.connect

import com.nimbusds.jose.*
import com.nimbusds.jose.crypto.ECDSASigner
import com.nimbusds.jose.jwk.Curve
import com.nimbusds.jose.jwk.gen.ECKeyGenerator
import com.nimbusds.jose.util.Base64URL
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

private const val IDENTITY = "https://clerk.t3.codes/oauth"
private const val RELAY = "https://relay.t3.codes"
private const val CLIENT_ID = "hzxSgY2cH10sDU2r"

class DeviceCode(val display: String, val link: String, val code: String, val interval: Long, val ttl: Long)
class T3Machine(val id: String, val label: String, val origin: String)
class ApprovalPending : Exception()

// This object and its proof key live only for the sign-in screen. Custom relays
// use direct pairing and never participate in this account exchange.
class T3Account(client: OkHttpClient = OkHttpClient()) {
    private val http = client.newBuilder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).callTimeout(20, TimeUnit.SECONDS).build()
    private val key by lazy { ECKeyGenerator(Curve.P_256).generate() }
    private var accountToken = ""

    private fun proof(url: String, token: String?): String {
        val claims = json("htu" to url, "htm" to "POST", "iat" to System.currentTimeMillis() / 1000,
            "jti" to uuid())
        if (token != null) {
            val hash = MessageDigest.getInstance("SHA-256").digest(token.toByteArray())
            claims.put("ath", Base64URL.encode(hash).toString())
        }
        val header = JWSHeader.Builder(JWSAlgorithm.ES256).type(JOSEObjectType("dpop+jwt"))
            .jwk(key.toPublicJWK()).build()
        return JWSObject(header, Payload(claims.toString())).apply { sign(ECDSASigner(key)) }.serialize()
    }

    private suspend fun request(url: String, body: RequestBody? = null, token: String? = null,
                                dpop: Boolean = false, polling: Boolean = false) = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url).apply {
            if (body != null) post(body)
            if (dpop) header("DPoP", proof(url, token))
            if (token != null) header("Authorization", (if (dpop) "DPoP " else "Bearer ") + token)
        }.build()
        suspendCancellableCoroutine<JSONObject> { continuation ->
            val call = http.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWith(Result.failure(e))
                }

                override fun onResponse(call: Call, response: Response) {
                    continuation.resumeWith(runCatching { response.use { decode(it, polling) } })
                }
            })
        }
    }

    private fun decode(response: Response, polling: Boolean): JSONObject {
        val result = JSONObject(response.body!!.string())
        if (!response.isSuccessful) {
            if (result.string("error") == "connect_approval_pending" ||
                result.string("code") == "connect_approval_pending") throw ApprovalPending()
            check(polling && response.code == 400 && result.string("error") in
                listOf("authorization_pending", "slow_down"))
        }
        return result
    }

    suspend fun begin(): DeviceCode {
        val reply = request("$IDENTITY/device_authorization", FormBody.Builder()
            .add("client_id", CLIENT_ID).add("scope", "openid profile email").build())
        val link = reply.string("verification_uri_complete").ifBlank { reply.getString("verification_uri") }
        val url = link.toHttpUrl()
        require(url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
            (url.host == "t3.codes" || url.host.endsWith(".t3.codes")))
        return DeviceCode(reply.getString("user_code"), link, reply.getString("device_code"),
            reply.optLong("interval", 5).coerceIn(1, 60) * 1000,
            reply.getLong("expires_in").coerceIn(1, 1800) * 1000)
    }

    suspend fun signIn(code: DeviceCode): List<T3Machine> {
        var interval = code.interval
        accountToken = withTimeoutOrNull(code.ttl) {
            var token = ""
            while (token.isBlank()) {
                delay(interval)
                val reply = request("$IDENTITY/token", FormBody.Builder()
                    .add("grant_type", "urn:ietf:params:oauth:grant-type:device_code")
                    .add("device_code", code.code).add("client_id", CLIENT_ID).build(), polling = true)
                when (reply.string("error")) {
                    "authorization_pending" -> continue
                    "slow_down" -> interval += 5000
                    else -> token = reply.getString("access_token")
                }
            }
            token
        } ?: error("Expired")
        return request("$RELAY/v1/environments", token = accountToken).getJSONArray("environments").let { rows ->
            List(rows.length()) {
                val row = rows.getJSONObject(it)
                T3Machine(row.getString("environmentId"), row.getString("label"), row.origin())
            }
        }
    }

    private fun JSONObject.origin() = serverOrigin(getJSONObject("endpoint").getString("httpBaseUrl"))
        .also { require(it.startsWith("https://")) }

    private fun JSONObject.body() = toString().toRequestBody("application/json".toMediaType())

    suspend fun pair(machine: T3Machine): Pairing {
        check(accountToken.isNotBlank())
        val relayToken = request("$RELAY/v1/client/dpop-token", FormBody.Builder()
            .add("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange")
            .add("subject_token", accountToken)
            .add("subject_token_type", "urn:ietf:params:oauth:token-type:jwt")
            .add("requested_token_type", "urn:ietf:params:oauth:token-type:access_token")
            .add("resource", RELAY).add("scope", "environment:connect").add("client_id", "t3-web")
            .build(), dpop = true).getString("access_token")
        val target = "$RELAY/v1/environments".toHttpUrl().newBuilder().addPathSegment(machine.id)
            .addPathSegment("connect").build().toString()
        val connected = request(target, json("clientProofKeyThumbprint" to key.computeThumbprint().toString()).body(),
            relayToken, dpop = true)
        val host = connected.origin()
        check(connected.getString("environmentId") == machine.id && host == machine.origin)
        check(request("$host/.well-known/t3/environment").getString("environmentId") == machine.id)
        val session = request("$host/oauth/token", bootstrapForm(connected.getString("credential")), dpop = true)
        val scheme = session.getString("token_type")
        check(scheme == "DPoP" || scheme == "Bearer")
        val pairing = request("$host/api/auth/pairing-token",
            json("label" to "p0code Android", "expiresInSeconds" to 300).body(),
            session.getString("access_token"), dpop = scheme == "DPoP")
        return manualPairing(host, pairing.getString("credential"))
    }
}
