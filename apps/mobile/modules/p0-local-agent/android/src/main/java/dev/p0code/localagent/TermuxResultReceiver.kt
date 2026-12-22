package dev.p0code.localagent

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class TermuxResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getIntExtra(Termux.RESULT_ID, 0)
        if (id == 0) return
        Termux.complete(id, intent.getBundleExtra("result"))
    }
}
