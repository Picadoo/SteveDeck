package com.stevedeck.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class KeepAliveReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "SteveDeckKeepAlive"
        private const val WATCHDOG_REQ_CODE = 1003
        const val WATCHDOG_INTERVAL_MS = 5 * 60 * 1000L
        const val ACTION_RESPAWN_ENGINE = "com.stevedeck.app.ACTION_RESPAWN_ENGINE"
        const val ACTION_WATCHDOG_TICK = "com.stevedeck.app.ACTION_WATCHDOG_TICK"

        private fun watchdogPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context.applicationContext, KeepAliveReceiver::class.java)
                .setAction(ACTION_WATCHDOG_TICK)
            return PendingIntent.getBroadcast(
                context.applicationContext,
                WATCHDOG_REQ_CODE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        fun scheduleWatchdog(context: Context, delayMs: Long = WATCHDOG_INTERVAL_MS) {
            try {
                val appCtx = context.applicationContext
                val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
                val triggerAt = SystemClock.elapsedRealtime() + delayMs.coerceAtLeast(30_000L)
                val pi = watchdogPendingIntent(appCtx)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
                } else {
                    am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
                }
            } catch (t: Throwable) {
                Log.w(TAG, "scheduleWatchdog skipped: ${t.message}")
            }
        }

        fun cancelWatchdog(context: Context) {
            try {
                val appCtx = context.applicationContext
                val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
                am.cancel(watchdogPendingIntent(appCtx))
            } catch (_: Throwable) {
            }
        }
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val appCtx = context.applicationContext
        val cfg = AppConfig.load(appCtx)
        val state = AppConfig.readState(appCtx)
        if (cfg.mode != AppConfig.MODE_LOCAL || state.phase == "stopped") return

        if (action == ACTION_RESPAWN_ENGINE) {
            AppConfig.appendLog(appCtx, TAG, "后台闹钟兜底触发：尝试拉起挂机引擎")
            try {
                EngineService.start(appCtx)
                scheduleWatchdog(appCtx)
            } catch (t: Throwable) {
                val msg = "后台闹钟兜底拉起失败：${t.message ?: t.javaClass.simpleName}"
                Log.w(TAG, msg, t)
                AppConfig.appendLog(appCtx, TAG, msg, t)
            }
            return
        }

        if (action == ACTION_WATCHDOG_TICK) {
            scheduleWatchdog(appCtx)
            val pending = goAsync()
            Thread({
                try {
                    val healthUrl = URL("http://127.0.0.1:${cfg.port}/health")
                    val healthBody = try {
                        val conn = (healthUrl.openConnection() as HttpURLConnection).apply {
                            connectTimeout = 2000
                            readTimeout = 2000
                            requestMethod = "GET"
                        }
                        val code = conn.responseCode
                        val body = if (code == 200) {
                            conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                        } else {
                            null
                        }
                        conn.disconnect()
                        body
                    } catch (_: Throwable) {
                        null
                    }

                    if (healthBody == null) {
                        AppConfig.appendLog(appCtx, TAG, "5分钟保活巡检发现引擎进程已退出，正在自动拉起")
                        try {
                            EngineService.start(appCtx)
                        } catch (t: Throwable) {
                            Log.w(TAG, "watchdog restart failed: ${t.message}")
                        }
                        return@Thread
                    }

                    val json = try { JSONObject(healthBody) } catch (_: Throwable) { null }
                    val bots = json?.optJSONObject("bots")
                    val total = bots?.optInt("total", 0) ?: 0
                    val online = bots?.optInt("online", 0) ?: 0
                    if (total > 0 && online == 0) {
                        try {
                            val nudgeUrl = URL("http://127.0.0.1:${cfg.port}/api/network-changed")
                            val conn = (nudgeUrl.openConnection() as HttpURLConnection).apply {
                                connectTimeout = 2000
                                readTimeout = 2000
                                requestMethod = "POST"
                                setRequestProperty("Authorization", "Bearer ${cfg.token}")
                                setFixedLengthStreamingMode(0)
                                doOutput = true
                            }
                            val code = conn.responseCode
                            conn.disconnect()
                            if (code == 200) {
                                AppConfig.appendLog(appCtx, TAG, "5分钟保活巡检发现全员离线，已触发引擎恢复连接")
                            }
                        } catch (_: Throwable) {
                        }
                    }
                } finally {
                    pending.finish()
                }
            }, "stevedeck-watchdog-probe").start()
        }
    }
}
