package com.stevedeck.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class KeepAliveReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "SteveDeckKeepAlive"
        const val ACTION_RESPAWN_ENGINE = "com.stevedeck.app.ACTION_RESPAWN_ENGINE"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ACTION_RESPAWN_ENGINE) return
        val cfg = AppConfig.load(context)
        val state = AppConfig.readState(context)
        if (cfg.mode != AppConfig.MODE_LOCAL || state.phase == "stopped") return

        AppConfig.appendLog(context, TAG, "后台闹钟兜底触发：尝试拉起挂机引擎")
        try {
            EngineService.start(context)
        } catch (t: Throwable) {
            val msg = "后台闹钟兜底拉起失败：${t.message ?: t.javaClass.simpleName}"
            Log.w(TAG, msg, t)
            AppConfig.appendLog(context, TAG, msg, t)
        }
    }
}
