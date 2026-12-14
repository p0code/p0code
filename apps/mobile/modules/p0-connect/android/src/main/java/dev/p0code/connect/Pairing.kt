package dev.p0code.connect

import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import java.net.URI
import java.util.UUID

fun json(vararg fields: Pair<String, Any>) = JSONObject().apply {
    fields.forEach { (key, value) -> put(key, value) }
}

fun JSONObject.string(key: String) = if (isNull(key)) "" else optString(key)
fun uuid() = UUID.randomUUID().toString()
class Pairing(val origin: String, val token: String)
fun bootstrapForm(token: String): FormBody =
    FormBody.Builder()
        .add("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange")
        .add("subject_token", token)
        .add("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap")
        .add("requested_token_type", "urn:ietf:params:oauth:token-type:access_token")
        .add("client_label", "p0code Android")
        .add("client_device_type", "mobile").add("client_os", "Android").build()

fun serverOrigin(address: String): String {
    val input = address.trim().let { if ("://" in it) it else "https://$it" }
    val uri = URI(input)
    require(uri.rawUserInfo == null && uri.rawPath in listOf("", "/") &&
        uri.rawQuery == null && uri.rawFragment == null && uri.host != null)
    val url = input.toHttpUrl()
    require(url.isHttps || url.host in listOf("localhost", "127.0.0.1"))
    return url.toString().dropLast(1)
}

fun manualPairing(host: String, code: String) =
    Pairing(serverOrigin(host), code.trim().also { require(it.isNotBlank()) })
