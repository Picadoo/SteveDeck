package com.stevedeck.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class BootReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "SteveDeckBoot"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }
        val cfg = AppConfig.load(context)
        val state = AppConfig.readState(context)
        if (cfg.mode != AppConfig.MODE_LOCAL || !cfg.autoStartOnBoot || state.phase == "stopped") {
            return
        }
        AppConfig.appendLog(context, TAG, "检测到设备开机/应用更新完成，自动拉起本地挂机引擎 ($action)")
        try {
            EngineService.start(context)
        } catch (t: Throwable) {
            val msg = "开机自启拉起失败：${t.message ?: t.javaClass.simpleName}"
            Log.w(TAG, msg, t)
            AppConfig.appendLog(context, TAG, msg, t)
        }
    }
}
