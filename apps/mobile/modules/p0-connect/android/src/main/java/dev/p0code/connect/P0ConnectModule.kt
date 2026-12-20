package dev.p0code.connect

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job

// Only the short-lived machine pairing code crosses the native boundary.
// Each screen owns its own sign-in attempt, including the device authorization poll.
class P0ConnectModule : Module() {
    private class Attempt {
        val account by lazy { T3Account() }
        val job = AtomicReference<Job?>(null)
        var challenge: DeviceCode? = null
        var machines: List<T3Machine> = emptyList()
    }

    private val attempts = java.util.concurrent.ConcurrentHashMap<String, Attempt>()

    private suspend fun <T> runStep(id: String, block: suspend (Attempt) -> T): T {
        val attempt = checkNotNull(attempts[id])
        val job = currentCoroutineContext().job
        check(attempt.job.compareAndSet(null, job)) { "A pairing step is already running for this sign-in." }
        return try {
            check(attempts[id] === attempt)
            block(attempt)
        } finally {
            attempt.job.compareAndSet(job, null)
        }
    }

    override fun definition() = ModuleDefinition {
        Name("P0Connect")

        Function("start") {
            val id = uuid()
            attempts[id] = Attempt()
            id
        }
        Function("cancel") { id: String ->
            attempts.remove(id)?.job?.get()?.cancel()
            Unit
        }
        OnDestroy {
            attempts.values.forEach { it.job.get()?.cancel() }
            attempts.clear()
        }
        AsyncFunction("begin").Coroutine { id: String ->
            runStep(id) { attempt ->
                val challenge = attempt.account.begin()
                attempt.challenge = challenge
                mapOf("display" to challenge.display, "link" to challenge.link)
            }
        }
        AsyncFunction("signIn").Coroutine { id: String ->
            runStep(id) { attempt ->
                val machines = attempt.account.signIn(checkNotNull(attempt.challenge))
                attempt.machines = machines
                machines.map { mapOf("id" to it.id, "label" to it.label, "origin" to it.origin) }
            }
        }
        AsyncFunction("pair").Coroutine { id: String, machineId: String ->
            runStep(id) { attempt ->
                val machine = attempt.machines.single { it.id == machineId }
                try {
                    val pairing = attempt.account.pair(machine)
                    mapOf("status" to "paired", "origin" to pairing.origin, "code" to pairing.token)
                } catch (_: ApprovalPending) {
                    mapOf("status" to "approval_pending")
                } catch (_: PairingCodeRequired) {
                    mapOf("status" to "pairing_code_required")
                }
            }
        }
    }
}
