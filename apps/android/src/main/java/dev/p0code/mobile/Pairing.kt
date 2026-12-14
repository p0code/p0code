package dev.p0code.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class Pairing(val origin: String, val token: String)

fun parsePairing(text: String): Pairing {
    val uri = URI(text.trim())
    fun param(raw: String?, name: String) = raw?.let {
        "https://localhost/?$it".toHttpUrl().queryParameter(name)
    }
    val link = if (uri.scheme in listOf("t3code", "p0code") && uri.host == "pair") {
        URI(requireNotNull(param(uri.rawFragment, "pairingUrl") ?: param(uri.rawQuery, "pairingUrl")))
    } else uri
    val target = (if (link.path == "/pair") param(link.rawQuery, "host") else null)
        ?.toHttpUrl() ?: link.toString().toHttpUrl()
    require(target.username.isEmpty() && target.password.isEmpty())
    require(target.isHttps || target.host == "127.0.0.1" || target.host == "localhost")
    val token = requireNotNull(param(link.rawFragment, "token") ?: param(link.rawQuery, "token"))
    require(token.isNotBlank())
    return Pairing(target.newBuilder().encodedPath("/").query(null).fragment(null).build().toString().dropLast(1), token)
}

fun bootstrapForm(token: String): FormBody =
    FormBody.Builder()
        .add("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange")
        .add("subject_token", token)
        .add("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap")
        .add("requested_token_type", "urn:ietf:params:oauth:token-type:access_token")
        .add("client_label", "p0code Android")
        .add("client_device_type", "mobile").add("client_os", "Android").build()

fun exchange(client: OkHttpClient, pairing: Pairing): String {
    val body = bootstrapForm(pairing.token)
    val request = Request.Builder().url(pairing.origin + "/oauth/token").post(body).build()
    return client.newCall(request).execute().use { response ->
        check(response.isSuccessful)
        val result = JSONObject(response.body!!.string())
        check(result.getString("token_type").equals("Bearer", true))
        result.getString("access_token").also { check(it.isNotBlank()) }
    }
}

// Each ciphertext is bound to the exact origin it was issued for.
class Machines(context: Context) {
    private val prefs = context.getSharedPreferences("machines", Context.MODE_PRIVATE)
    private val key by lazy {
        val alias = "p0code.sessions"
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        store.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            generateKey()
        }
    }
    fun list() = prefs.all.keys.sorted()
    fun forget(origin: String) = prefs.edit().remove(origin).apply()

    fun save(origin: String, token: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(origin.toByteArray())
        val bytes = cipher.iv + cipher.doFinal(token.toByteArray())
        prefs.edit().putString(origin, Base64.encodeToString(bytes, Base64.NO_WRAP)).apply()
    }

    fun read(origin: String): String {
        val bytes = Base64.decode(prefs.getString(origin, null)!!, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(origin.toByteArray())
        return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
    }
}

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
