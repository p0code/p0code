package dev.p0code.localagent

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import kotlinx.coroutines.CompletableDeferred
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

// Termux's documented RUN_COMMAND API:
// https://github.com/termux/termux-app/wiki/RUN_COMMAND-Intent
internal object Termux {
    const val PACKAGE = "com.termux"
    const val PERMISSION = "com.termux.permission.RUN_COMMAND"
    private const val SERVICE = "com.termux.app.RunCommandService"
    private const val ACTION = "com.termux.RUN_COMMAND"
    private const val PREFIX = "/data/data/com.termux/files"
    private const val BASH = "$PREFIX/usr/bin/bash"
    private const val HOME = "$PREFIX/home"
    private const val EXTRA = "com.termux.RUN_COMMAND_"

    data class Result(val stdout: String, val stderr: String, val exitCode: Int?, val error: String?)

    private val nextRequest = AtomicInteger(1)
    private val pending = ConcurrentHashMap<Int, CompletableDeferred<Result>>()

    fun isInstalled(context: Context): Boolean =
        try {
            context.packageManager.getPackageInfo(PACKAGE, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }

    fun hasPermission(context: Context): Boolean =
        context.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED

    fun launchIntent(context: Context): Intent? = context.packageManager.getLaunchIntentForPackage(PACKAGE)

    /** Starts `bash -c script` as a Termux background task. With [resultId], Termux reports back. */
    fun start(context: Context, script: String, label: String, resultId: Int? = null) {
        val intent = Intent(ACTION).setClassName(PACKAGE, SERVICE)
            .putExtra("${EXTRA}PATH", BASH)
            .putExtra("${EXTRA}ARGUMENTS", arrayOf("-c", script))
            .putExtra("${EXTRA}WORKDIR", HOME)
            .putExtra("${EXTRA}BACKGROUND", true)
            .putExtra("${EXTRA}COMMAND_LABEL", label)
        if (resultId != null) {
            val callback = Intent(context, TermuxResultReceiver::class.java).putExtra(RESULT_ID, resultId)
            // Mutable so Termux can attach the result bundle. The explicit component keeps it ours.
            val flags = PendingIntent.FLAG_ONE_SHOT or
                (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
            intent.putExtra("${EXTRA}PENDING_INTENT", PendingIntent.getBroadcast(context, resultId, callback, flags))
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
        else context.startService(intent)
    }

    fun register(): Pair<Int, CompletableDeferred<Result>> {
        val id = nextRequest.getAndIncrement()
        val deferred = CompletableDeferred<Result>()
        pending[id] = deferred
        return id to deferred
    }

    fun forget(id: Int) {
        pending.remove(id)
    }

    fun complete(id: Int, bundle: Bundle?) {
        val deferred = pending.remove(id) ?: return
        if (bundle == null) {
            deferred.complete(Result("", "", null, "Termux returned no result."))
            return
        }
        // err is Termux's Errno code; -1 means success.
        val err = bundle.getInt("err", -1)
        val exitCode = if (bundle.containsKey("exitCode")) bundle.getInt("exitCode") else null
        deferred.complete(
            Result(
                stdout = bundle.getString("stdout").orEmpty(),
                stderr = bundle.getString("stderr").orEmpty(),
                exitCode = exitCode,
                error = if (err == -1) null else bundle.getString("errmsg") ?: "Termux error $err",
            ),
        )
    }

    const val RESULT_ID = "dev.p0code.localagent.RESULT_ID"
}
