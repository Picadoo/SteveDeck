package com.stevedeck.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.ZipInputStream

class EngineService : Service() {

    companion object {
        private const val TAG = "SteveDeckService"
        private const val CHANNEL_ID = "stevedeck_engine_channel"
        private const val NOTIF_ID = 1001
        private const val RESPAWN_ALARM_REQ_CODE = 1002
        private const val HEALTH_FAIL_LIMIT = 3

        const val ACTION_START = "com.stevedeck.app.ACTION_START_ENGINE"
        const val ACTION_STOP = "com.stevedeck.app.ACTION_STOP_ENGINE"

        fun start(context: Context) {
            val intent = Intent(context, EngineService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, EngineService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Throwable) {
                context.stopService(Intent(context, EngineService::class.java))
            }
        }
    }

    private val started = AtomicBoolean(false)
    private val selfHealing = AtomicBoolean(false)
    private val lockGuard = Any()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var systemWakeReceiver: BroadcastReceiver? = null
    @Volatile
    private var networkWasLost = false
    @Volatile
    private var lastValidated = true
    @Volatile
    private var serviceStartedAtMs = 0L
    @Volatile
    private var lastNetworkNudgeAtMs = 0L
    @Volatile
    private var stopping = false
    @Volatile
    private var currentLocalNonce: String? = null

    private data class HealthSnapshot(val total: Int, val online: Int, val reconnecting: Int)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    private fun requestGracefulShutdownAndKill() {
        val cfg = AppConfig.load(this)
        val killed = AtomicBoolean(false)
        val killNow = {
            if (killed.compareAndSet(false, true)) {
                Process.killProcess(Process.myPid())
            }
        }
        // 兜底强杀定时（2.2 秒）：防止引擎卡死时服务进程残留
        Handler(Looper.getMainLooper()).postDelayed({ killNow() }, 2200L)
        Thread({
            try {
                val url = URL("http://127.0.0.1:${cfg.port}/api/local-shutdown")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 500
                    readTimeout = 1200
                    requestMethod = "POST"
                    setRequestProperty("Authorization", "Bearer ${cfg.token}")
                    setFixedLengthStreamingMode(0)
                    doOutput = true
                }
                val code = conn.responseCode
                conn.disconnect()
                if (code == 200) {
                    // 给 Node 进程短暂窗口刷盘会话/每日在线记录并平滑断开 MC Socket(P1-24)
                    Thread.sleep(600L)
                }
            } catch (_: Throwable) {
            } finally {
                Handler(Looper.getMainLooper()).post { killNow() }
            }
        }, "stevedeck-graceful-stop").start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopping = true
            AppConfig.writeState(this, "stopped", "引擎已停止")
            cancelRespawnAlarm()
            KeepAliveReceiver.cancelWatchdog(this)
            unregisterWakeMonitor()
            unregisterNetworkMonitor()
            releaseLocks()
            stopForegroundCompat()
            stopSelf()
            // 先请求本地 Node 优雅落盘关停，再退出独立 :engine 进程
            requestGracefulShutdownAndKill()
            return START_NOT_STICKY
        }

        // 系统 START_STICKY 自动拉起（intent == null）：仅在本机模式且未主动停止时恢复挂机
        if (intent == null) {
            val cfg = AppConfig.load(this)
            val state = AppConfig.readState(this)
            if (cfg.mode != AppConfig.MODE_LOCAL || state.phase == "stopped") {
                try {
                    startForegroundCompat(buildNotification("挂机引擎已停止"))
                } catch (_: Throwable) {
                }
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }
            AppConfig.appendLog(this, TAG, "后台挂机引擎由系统自动拉起恢复 (START_STICKY)")
        }

        val firstStart = started.compareAndSet(false, true)
        val notifText = if (firstStart) {
            "正在初始化挂机引擎…"
        } else {
            // 引擎已在运行（界面被回收重建再次 startService）：保留运行中通知，不再改写回「正在初始化」
            AppConfig.readState(this).message.ifBlank { "挂机引擎运行中" }
        }

        try {
            startForegroundCompat(buildNotification(notifText))
        } catch (t: Throwable) {
            if (firstStart) started.set(false)
            val msg = "前台服务初始化失败：${t.message ?: t.javaClass.simpleName}"
            Log.e(TAG, msg, t)
            AppConfig.appendLog(this, TAG, msg, t)
            AppConfig.writeState(this, "error", msg)
            stopSelf()
            return START_NOT_STICKY
        }

        if (firstStart) {
            serviceStartedAtMs = SystemClock.elapsedRealtime()
            cancelRespawnAlarm()
            KeepAliveReceiver.scheduleWatchdog(this)
            acquireLocks()
            registerNetworkMonitor()
            registerWakeMonitor()
            // Android ART 默认子线程栈仅 ~1MB，V8 + Mineflayer 深度模块加载/协议解析易栈溢出，显式给 4MB 栈
            Thread(null, { runEngineLoop() }, "stevedeck-node-main", 4L * 1024L * 1024L).start()
        } else {
            KeepAliveReceiver.scheduleWatchdog(this)
            ensureLocksHeld()
            registerNetworkMonitor()
            registerWakeMonitor()
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (!stopping && AppConfig.load(this).mode == AppConfig.MODE_LOCAL) {
            AppConfig.appendLog(this, TAG, "界面已从最近任务划掉，独立 :engine 进程继续后台挂机")
            KeepAliveReceiver.scheduleWatchdog(this)
            ensureLocksHeld()
            val state = AppConfig.readState(this)
            updateNotification(state.message.ifBlank { "挂机引擎后台运行中" })
        }
    }

    override fun onDestroy() {
        unregisterWakeMonitor()
        unregisterNetworkMonitor()
        releaseLocks()
        super.onDestroy()
    }

    private fun runEngineLoop() {
        var exitCode: Int? = null
        try {
            val cfg = AppConfig.load(this)
            val engineDir = ensureBundleExtracted()
            val entryScript = File(engineDir, "dist/bin/serve.js")
            val uiDistDir = File(engineDir, "ui-dist")
            val dataDir = AppConfig.dataDir(this)
            val logFile = AppConfig.logFile(this)

            if (!entryScript.exists()) {
                throw IllegalStateException("引擎入口缺失：${entryScript.absolutePath}")
            }

            AppConfig.writeState(this, "starting", "正在启动本地挂机引擎（端口 ${cfg.port}）…")
            updateNotification("正在启动挂机引擎（端口 ${cfg.port}）…")

            val localNonce = AppConfig.generateAndSaveLocalNonce(this)
            currentLocalNonce = localNonce

            // 后台监测 /health 并执行 60s 保活巡检（确认锁不脱落 + 进程未假死）
            Thread({ watchHealthAndKeepAlive(cfg) }, "stevedeck-health-watch").start()

            val envList = mutableListOf(
                "NODE_ENV=production",
                "MCBOT_LOW_MEMORY=${if (cfg.fullMode) "0" else "1"}",
                "PORT=${cfg.port}",
                "ENGINE_HOST=${if (cfg.lanEnabled) "0.0.0.0" else "127.0.0.1"}",
                "ENGINE_TOKEN=${cfg.token}",
                "STEVEDECK_LOCAL_NONCE=$localNonce",
                "MCBOT_DATA_DIR=${dataDir.absolutePath}",
                "MCBOT_UI_DIST=${uiDistDir.absolutePath}",
                "HOME=${dataDir.absolutePath}",
                "TMPDIR=${cacheDir.absolutePath}",
            )
            if (cfg.lanEnabled) {
                AppConfig.getLanIpv4()?.let { ip ->
                    envList.add("ENGINE_PUBLIC_HOST=$ip")
                }
            }

            val heapMb = if (cfg.fullMode) cfg.maxHeapMb.coerceAtLeast(512) else cfg.maxHeapMb.coerceAtMost(384)
            val argv = if (cfg.fullMode) {
                arrayOf(
                    "node",
                    "--max-old-space-size=$heapMb",
                    "--max-semi-space-size=8",
                    entryScript.absolutePath,
                )
            } else {
                arrayOf(
                    "node",
                    "--max-old-space-size=$heapMb",
                    "--max-semi-space-size=4",
                    "--optimize-for-size",
                    entryScript.absolutePath,
                )
            }
            AppConfig.appendLog(
                this,
                TAG,
                "启动本地引擎 (${if (cfg.fullMode) "全量3D模式" else "省电挂机模式"}, heap=${heapMb}MB, port=${cfg.port}, lan=${cfg.lanEnabled})",
            )

            val rc = NodeBridge.startNode(
                argv = argv,
                envPairs = envList.toTypedArray(),
                cwd = engineDir.absolutePath,
                logPath = logFile.absolutePath,
            )
            exitCode = rc

            if (!stopping) {
                val msg = "引擎异常退出（exit=$rc），请点右上角「日志」排查"
                Log.e(TAG, msg)
                AppConfig.appendLog(this, TAG, msg)
            }
        } catch (t: Throwable) {
            val msg = "引擎启动失败：${t.message ?: t.javaClass.simpleName}"
            Log.e(TAG, msg, t)
            AppConfig.appendLog(this, TAG, msg, t)
        } finally {
            if (!stopping) {
                val codeLabel = exitCode?.toString() ?: "异常"
                triggerSelfHealRestart("引擎异常退出（exit=$codeLabel）", 1500L)
            } else {
                cancelRespawnAlarm()
                unregisterNetworkMonitor()
                releaseLocks()
                stopForegroundCompat()
                stopSelf()
                // 确保下次启动 Service 拿到全新进程和 V8 实例
                Handler(Looper.getMainLooper()).postDelayed({
                    Process.killProcess(Process.myPid())
                }, 250)
            }
        }
    }

    private fun respawnPendingIntent(): PendingIntent {
        val intent = Intent(this, KeepAliveReceiver::class.java).setAction(KeepAliveReceiver.ACTION_RESPAWN_ENGINE)
        return PendingIntent.getBroadcast(
            this,
            RESPAWN_ALARM_REQ_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun scheduleRespawnAlarm(delayMs: Long) {
        try {
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val triggerAt = SystemClock.elapsedRealtime() + delayMs.coerceAtLeast(3_000L)
            val pi = respawnPendingIntent()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "scheduleRespawnAlarm skipped: ${t.message}")
        }
    }

    private fun cancelRespawnAlarm() {
        try {
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            am.cancel(respawnPendingIntent())
        } catch (_: Throwable) {
        }
    }

    private fun triggerSelfHealRestart(reason: String, delayBaseMs: Long = 1500L) {
        if (stopping || !selfHealing.compareAndSet(false, true)) return
        val crashes = AppConfig.recordEngineCrash(this)
        if (crashes <= 3) {
            AppConfig.appendLog(
                this,
                TAG,
                "$reason（5分钟内第 $crashes 次），已安排后台双保险自动拉起",
            )
            AppConfig.writeState(this, "starting", "引擎异常中断，正在自动恢复…")
            updateNotification("引擎异常中断，正在自动恢复…")
            // 通知 AlarmManager 兜底拉起，同时保留前台服务 Sticky 语义由系统重建，对抗国产 ROM 延迟
            scheduleRespawnAlarm(5_000L + delayBaseMs * crashes)
            unregisterNetworkMonitor()
            releaseLocks()
            Handler(Looper.getMainLooper()).postDelayed({
                Process.killProcess(Process.myPid())
            }, (delayBaseMs * crashes).coerceAtLeast(200L))
        } else {
            val msg = "$reason（5 分钟内连续 $crashes 次），已暂停自动拉起（防无限重启耗电），请检查「日志」"
            AppConfig.appendLog(this, TAG, msg)
            AppConfig.writeState(this, "error", msg)
            updateNotification("引擎多次崩溃，已停止")
            cancelRespawnAlarm()
            KeepAliveReceiver.cancelWatchdog(this)
            unregisterWakeMonitor()
            unregisterNetworkMonitor()
            releaseLocks()
            stopForegroundCompat()
            stopSelf()
            Handler(Looper.getMainLooper()).postDelayed({
                Process.killProcess(Process.myPid())
            }, 250)
        }
    }

    private fun probeLocalHealth(port: Int, timeoutMs: Int): HealthSnapshot? {
        val nonce = currentLocalNonce ?: AppConfig.readLocalNonce(this) ?: return null
        val challenge = AppConfig.randomChallenge()
        val url = URL("http://127.0.0.1:$port/health")
        return try {
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                requestMethod = "GET"
                setRequestProperty("X-SteveDeck-Challenge", challenge)
            }
            val code = conn.responseCode
            val body = if (code == 200) {
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } else {
                ""
            }
            conn.disconnect()
            if (code != 200) return null
            val json = try { JSONObject(body) } catch (_: Throwable) { null } ?: return null
            if (json.optString("status", "") != "ok") return null
            if (json.optInt("protocolVersion", 0) < 1) return null
            val proof = json.optString("instanceProof", "").trim().lowercase(Locale.US)
            val expectedProof = AppConfig.hmacSha256Hex(nonce, challenge)
            if (proof.length != expectedProof.length ||
                !MessageDigest.isEqual(proof.toByteArray(Charsets.UTF_8), expectedProof.toByteArray(Charsets.UTF_8))
            ) {
                return null
            }
            val bots = json.optJSONObject("bots") ?: return null
            HealthSnapshot(
                total = bots.optInt("total", 0),
                online = bots.optInt("online", 0),
                reconnecting = bots.optInt("reconnecting", 0),
            )
        } catch (_: Throwable) {
            null
        }
    }

    private fun buildStatusLabel(cfg: AndroidEngineConfig, snap: HealthSnapshot): String {
        val lanIp = if (cfg.lanEnabled) AppConfig.getLanIpv4() else null
        val netPart = if (lanIp != null) "局域网 http://$lanIp:${cfg.port}" else "端口 ${cfg.port}"
        return if (snap.total > 0) {
            val recPart = if (snap.reconnecting > 0) " · 重连中 ${snap.reconnecting}" else ""
            "在线 ${snap.online}/${snap.total}$recPart · $netPart"
        } else {
            "运行中 · 暂无机器人 · $netPart"
        }
    }

    private fun watchHealthAndKeepAlive(cfg: AndroidEngineConfig) {
        // Phase 1：等待引擎 HTTP /health 就绪（最多 90s，兼容慢闪存云手机；超时后自动走自愈恢复，不静默挂起）
        var ready = false
        var lastNotifLabel = ""
        for (i in 0 until 180) {
            if (stopping) return
            val snap = probeLocalHealth(cfg.port, timeoutMs = 800)
            if (snap != null) {
                val label = buildStatusLabel(cfg, snap)
                lastNotifLabel = label
                AppConfig.writeState(this, "running", label)
                updateNotification(label)
                ready = true
                break
            }
            try {
                Thread.sleep(500)
            } catch (_: InterruptedException) {
                return
            }
        }
        if (!ready) {
            if (!stopping) {
                triggerSelfHealRestart("引擎启动超过 90 秒未就绪", 1000L)
            }
            return
        }

        // Phase 2：7×24 保活巡检（每 60s 确保锁未脱落 + /health 存活 + 通知栏实时更新；
        // 连续稳定满 3 分钟再清零崩溃预算，避免进服后秒 OOM 绕过熔断；连续 3 分钟无响应触发自愈重建）
        var consecutiveFails = 0
        var healthyConsecutiveChecks = 0
        var allOfflineChecks = 0
        while (!stopping && started.get()) {
            try {
                Thread.sleep(60_000L)
            } catch (_: InterruptedException) {
                return
            }
            if (stopping || !started.get()) return
            ensureLocksHeld()
            val snap = probeLocalHealth(cfg.port, timeoutMs = 2500)
            if (snap != null) {
                consecutiveFails = 0
                healthyConsecutiveChecks++
                if (healthyConsecutiveChecks == 3) {
                    AppConfig.resetEngineCrashBudget(this)
                }
                if (snap.total > 0 && snap.online == 0) {
                    allOfflineChecks++
                    if (allOfflineChecks >= 2 && allOfflineChecks % 2 == 0) {
                        onSystemNetworkChanged("后台巡检发现全员离线，触发重连恢复")
                    }
                } else {
                    allOfflineChecks = 0
                }
                val label = buildStatusLabel(cfg, snap)
                if (label != lastNotifLabel) {
                    lastNotifLabel = label
                    AppConfig.writeState(this, "running", label)
                    updateNotification(label)
                }
            } else {
                healthyConsecutiveChecks = 0
                consecutiveFails++
                AppConfig.appendLog(this, TAG, "后台保活巡检：引擎 /health 无响应 ($consecutiveFails/$HEALTH_FAIL_LIMIT)")
                if (consecutiveFails >= HEALTH_FAIL_LIMIT) {
                    triggerSelfHealRestart("引擎连续 3 分钟无响应", 250L)
                    return
                }
            }
        }
    }

    private fun registerNetworkMonitor() {
        if (networkCallback != null) return
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    networkWasLost = false
                    onSystemNetworkChanged("系统网络已切换/恢复")
                }

                override fun onLost(network: Network) {
                    networkWasLost = true
                    lastValidated = false
                }

                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    val validated = hasInternet && (
                        Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
                            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                        )
                    if (validated && (networkWasLost || !lastValidated)) {
                        networkWasLost = false
                        onSystemNetworkChanged("网络连接恢复可用")
                    }
                    lastValidated = validated
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                cm.registerDefaultNetworkCallback(cb)
            } else {
                val req = NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build()
                cm.registerNetworkCallback(req, cb)
            }
            connectivityManager = cm
            networkCallback = cb
        } catch (t: Throwable) {
            Log.w(TAG, "registerNetworkMonitor skipped: ${t.message}")
        }
    }

    private fun registerWakeMonitor() {
        if (systemWakeReceiver != null) return
        try {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    val act = intent?.action ?: return
                    if (stopping || !started.get()) return
                    if (act == Intent.ACTION_SCREEN_ON) {
                        ensureLocksHeld()
                        onSystemNetworkChanged("屏幕点亮巡检")
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
                        act == PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED
                    ) {
                        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                        if (pm?.isDeviceIdleMode != true) {
                            ensureLocksHeld()
                            onSystemNetworkChanged("退出系统休眠恢复")
                        }
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_ON)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    addAction(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED)
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(receiver, filter)
            }
            systemWakeReceiver = receiver
        } catch (t: Throwable) {
            Log.w(TAG, "registerWakeMonitor skipped: ${t.message}")
        }
    }

    private fun unregisterWakeMonitor() {
        val receiver = systemWakeReceiver
        systemWakeReceiver = null
        if (receiver != null) {
            try {
                unregisterReceiver(receiver)
            } catch (_: Throwable) {
            }
        }
    }

    private fun unregisterNetworkMonitor() {
        val cm = connectivityManager
        val cb = networkCallback
        connectivityManager = null
        networkCallback = null
        if (cm != null && cb != null) {
            try {
                cm.unregisterNetworkCallback(cb)
            } catch (_: Throwable) {
            }
        }
    }

    private fun onSystemNetworkChanged(reason: String) {
        if (stopping || !started.get()) return
        val now = SystemClock.elapsedRealtime()
        if (now - serviceStartedAtMs < 5_000L) return
        if (now - lastNetworkNudgeAtMs < 2_500L) return
        lastNetworkNudgeAtMs = now
        ensureLocksHeld()
        Thread({
            try {
                Thread.sleep(600)
                if (stopping || !started.get()) return@Thread
                val cfg = AppConfig.load(this)
                if (cfg.mode != AppConfig.MODE_LOCAL) return@Thread
                val url = URL("http://127.0.0.1:${cfg.port}/api/network-changed")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 2000
                    readTimeout = 2000
                    requestMethod = "POST"
                    setRequestProperty("Authorization", "Bearer ${cfg.token}")
                    setFixedLengthStreamingMode(0)
                    doOutput = true
                }
                val code = conn.responseCode
                val body = if (code == 200) {
                    conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                } else {
                    ""
                }
                conn.disconnect()
                if (code == 200) {
                    val nudged = try { JSONObject(body).optInt("nudged", 0) } catch (_: Throwable) { 0 }
                    if (nudged > 0) {
                        AppConfig.appendLog(this, TAG, "$reason：已通知引擎立即恢复 $nudged 个机器人连接")
                    }
                    probeLocalHealth(cfg.port, timeoutMs = 1500)?.let { snap ->
                        val label = buildStatusLabel(cfg, snap)
                        AppConfig.writeState(this, "running", label)
                        updateNotification(label)
                    }
                }
            } catch (_: Throwable) {
            }
        }, "stevedeck-net-nudge").start()
    }

    private fun ensureBundleExtracted(): File {
        val metaRaw = assets.open("engine-bundle.meta.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
        val meta = JSONObject(metaRaw)
        val expectedHash = meta.getString("sha256")
        val targetDir = AppConfig.engineDir(this)
        val hashFile = File(targetDir, ".bundle-hash")

        if (hashFile.exists() && hashFile.readText(Charsets.UTF_8).trim() == expectedHash &&
            File(targetDir, "dist/bin/serve.js").exists()
        ) {
            return targetDir
        }

        AppConfig.writeState(this, "extracting", "首次运行，正在解压内置挂机引擎…")
        updateNotification("正在解压内置引擎资源…")

        val tmpDir = File(filesDir, "engine.tmp")
        if (tmpDir.exists()) tmpDir.deleteRecursively()
        tmpDir.mkdirs()

        val createdDirs = HashSet<String>(512)
        val buffer = ByteArray(64 * 1024)
        var count = 0
        val t0 = System.currentTimeMillis()
        AppConfig.appendLog(this, TAG, "开始解压内置引擎资源 (sha256=${expectedHash.take(12)})")

        assets.open("engine-bundle.zip").use { rawIn ->
            ZipInputStream(BufferedInputStream(rawIn, 128 * 1024)).use { zis ->
                while (true) {
                    val entry = zis.nextEntry ?: break
                    val name = entry.name
                    // 纯内存路径穿越校验（替代每文件调 canonicalPath 的 5000+ 次 realpath 系统调用，云手机解压提速 3~5x）
                    if (name.isEmpty() || name.startsWith("/") || name.indexOf('\\') >= 0 || name.indexOf('\u0000') >= 0) {
                        throw SecurityException("检测到非法压缩包路径：$name")
                    }
                    var segStart = 0
                    while (segStart <= name.length) {
                        val slash = name.indexOf('/', segStart)
                        val segEnd = if (slash < 0) name.length else slash
                        val segLen = segEnd - segStart
                        if (segLen == 2 && name[segStart] == '.' && name[segStart + 1] == '.') {
                            throw SecurityException("检测到非法压缩包路径：$name")
                        }
                        if (slash < 0) break
                        segStart = slash + 1
                    }

                    val outFile = File(tmpDir, name)
                    if (entry.isDirectory) {
                        if (createdDirs.add(name)) outFile.mkdirs()
                    } else {
                        val lastSlash = name.lastIndexOf('/')
                        if (lastSlash > 0) {
                            val dirKey = name.substring(0, lastSlash)
                            if (createdDirs.add(dirKey)) outFile.parentFile?.mkdirs()
                        }
                        FileOutputStream(outFile).use { fos ->
                            while (true) {
                                val read = zis.read(buffer)
                                if (read <= 0) break
                                fos.write(buffer, 0, read)
                            }
                        }
                        count++
                        if (count % 200 == 0) {
                            AppConfig.writeState(this, "extracting", "正在解压内置引擎（已解压 $count 个文件）…")
                        }
                    }
                    zis.closeEntry()
                }
            }
        }

        File(tmpDir, ".bundle-hash").writeText(expectedHash, Charsets.UTF_8)

        val backupDir = File(filesDir, "engine.old")
        if (backupDir.exists()) backupDir.deleteRecursively()
        if (targetDir.exists() && !targetDir.renameTo(backupDir)) {
            targetDir.deleteRecursively()
        }
        if (!tmpDir.renameTo(targetDir)) {
            throw IllegalStateException("替换引擎目录失败")
        }
        if (backupDir.exists()) backupDir.deleteRecursively()
        val elapsedMs = System.currentTimeMillis() - t0
        val summary = "引擎资源解压完成（$count 个文件，耗时 ${elapsedMs}ms，sha256=${expectedHash.take(12)}）"
        Log.i(TAG, summary)
        AppConfig.appendLog(this, TAG, summary)
        return targetDir
    }

    private fun acquireLocks() {
        ensureLocksHeld()
    }

    private fun ensureLocksHeld() {
        synchronized(lockGuard) {
            try {
                if (wakeLock == null || wakeLock?.isHeld != true) {
                    val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SteveDeck::EngineWakeLock").apply {
                        setReferenceCounted(false)
                        acquire()
                    }
                }
            } catch (t: Throwable) {
                Log.w(TAG, "WakeLock acquire skipped: ${t.message}")
            }
            try {
                if (wifiLock == null || wifiLock?.isHeld != true) {
                    val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                    // 后台/息屏保活必须用 HIGH_PERF：Android 10+ 的 LOW_LATENCY 在熄屏或退后台时会被系统自动停用
                    @Suppress("DEPRECATION")
                    val mode = WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    wifiLock = wm.createWifiLock(mode, "SteveDeck::EngineWifiLock").apply {
                        setReferenceCounted(false)
                        acquire()
                    }
                }
            } catch (t: Throwable) {
                Log.w(TAG, "WifiLock acquire skipped: ${t.message}")
            }
        }
    }

    private fun releaseLocks() {
        synchronized(lockGuard) {
            try {
                wakeLock?.let { if (it.isHeld) it.release() }
            } catch (_: Throwable) {
            }
            wakeLock = null
            try {
                wifiLock?.let { if (it.isHeld) it.release() }
            } catch (_: Throwable) {
            }
            wifiLock = null
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "SteveDeck 挂机引擎",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "保持本地 Minecraft 挂机引擎在前台运行"
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, EngineService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

        builder
            .setContentTitle("SteveDeck 挂机引擎")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_stevedeck)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, "停止引擎", stopIntent).build())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    private fun updateNotification(text: String) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID, buildNotification(text))
        } catch (_: Throwable) {
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }
}
