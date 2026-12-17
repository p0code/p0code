package dev.p0code.localagent

import android.content.Intent
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.withTimeout

class P0LocalAgentModule : Module() {
    private val context
        get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

    private fun requireReady() {
        check(Termux.isInstalled(context)) { "Termux is not installed." }
        check(Termux.hasPermission(context)) { "p0code may not run Termux commands yet." }
    }

    override fun definition() = ModuleDefinition {
        Name("P0LocalAgent")

        Function("isTermuxInstalled") { Termux.isInstalled(context) }
        Function("hasPermission") { Termux.hasPermission(context) }

        AsyncFunction("requestPermission") { promise: Promise ->
            val permissions = appContext.permissions ?: throw Exceptions.PermissionsModuleNotFound()
            Permissions.askForPermissionsWithPermissionsManager(permissions, promise, Termux.PERMISSION)
        }

        Function("openTermux") {
            val intent = Termux.launchIntent(context) ?: return@Function false
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        }

        // A long-running task (the server). Termux owns its lifecycle and shows it in its notification.
        Function("launch") { script: String, label: String ->
            requireReady()
            Termux.start(context, script, label)
        }

        AsyncFunction("run").Coroutine { script: String, label: String, timeoutMs: Int ->
            requireReady()
            val (id, deferred) = Termux.register()
            try {
                Termux.start(context, script, label, id)
                val result = withTimeout(timeoutMs.toLong()) { deferred.await() }
                mapOf(
                    "stdout" to result.stdout,
                    "stderr" to result.stderr,
                    "exitCode" to result.exitCode,
                    "error" to result.error,
                )
            } finally {
                Termux.forget(id)
            }
        }
    }
}
