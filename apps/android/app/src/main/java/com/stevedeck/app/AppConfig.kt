package com.stevedeck.app

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.NetworkInterface
import java.security.SecureRandom

data class AndroidEngineConfig(
    val port: Int = 8723,
    val token: String,
    val lanEnabled: Boolean = false,
    val maxHeapMb: Int = 384,
)

data class EngineRuntimeState(
    val phase: String,
    val message: String,
    val updatedAt: Long,
)

object AppConfig {
    private const val CONFIG_FILE = "android-config.json"
    private const val STATE_FILE = "engine-state.json"

    fun dataDir(context: Context): File = File(context.filesDir, "data").apply { mkdirs() }
    fun engineDir(context: Context): File = File(context.filesDir, "engine")
    fun logFile(context: Context): File = File(dataDir(context), "engine.log")

    private fun randomHexToken(bytes: Int = 24): String {
        val buf = ByteArray(bytes)
        SecureRandom().nextBytes(buf)
        val sb = StringBuilder(bytes * 2)
        for (b in buf) sb.append(String.format("%02x", b))
        return sb.toString()
    }

    @Synchronized
    fun load(context: Context): AndroidEngineConfig {
        val file = File(context.filesDir, CONFIG_FILE)
        if (file.exists()) {
            try {
                val j = JSONObject(file.readText(Charsets.UTF_8))
                val port = j.optInt("port", 8723).coerceIn(1024, 65535)
                val token = j.optString("token", "").trim().ifEmpty { randomHexToken() }
                val lan = j.optBoolean("lanEnabled", false)
                val heap = j.optInt("maxHeapMb", 384).coerceIn(192, 2048)
                val cfg = AndroidEngineConfig(port, token, lan, heap)
                if (j.optString("token", "").trim().isEmpty()) save(context, cfg)
                return cfg
            } catch (_: Throwable) {
                // 配置文件损坏时安全重建
            }
        }
        val created = AndroidEngineConfig(token = randomHexToken())
        save(context, created)
        return created
    }

    @Synchronized
    fun save(context: Context, cfg: AndroidEngineConfig) {
        val j = JSONObject().apply {
            put("port", cfg.port)
            put("token", cfg.token)
            put("lanEnabled", cfg.lanEnabled)
            put("maxHeapMb", cfg.maxHeapMb)
        }
        val dest = File(context.filesDir, CONFIG_FILE)
        val tmp = File(context.filesDir, "$CONFIG_FILE.tmp")
        tmp.writeText(j.toString(2), Charsets.UTF_8)
        if (!tmp.renameTo(dest)) {
            dest.writeText(j.toString(2), Charsets.UTF_8)
            tmp.delete()
        }
    }

    fun writeState(context: Context, phase: String, message: String) {
        try {
            val j = JSONObject().apply {
                put("phase", phase)
                put("message", message)
                put("updatedAt", System.currentTimeMillis())
            }
            val dest = File(context.filesDir, STATE_FILE)
            val tmp = File(context.filesDir, "$STATE_FILE.tmp")
            tmp.writeText(j.toString(), Charsets.UTF_8)
            if (!tmp.renameTo(dest)) {
                dest.writeText(j.toString(), Charsets.UTF_8)
                tmp.delete()
            }
        } catch (_: Throwable) {
        }
    }

    fun readState(context: Context): EngineRuntimeState {
        return try {
            val file = File(context.filesDir, STATE_FILE)
            if (!file.exists()) return EngineRuntimeState("starting", "正在启动引擎…", 0L)
            val j = JSONObject(file.readText(Charsets.UTF_8))
            EngineRuntimeState(
                phase = j.optString("phase", "starting"),
                message = j.optString("message", "正在启动引擎…"),
                updatedAt = j.optLong("updatedAt", 0L),
            )
        } catch (_: Throwable) {
            EngineRuntimeState("starting", "正在启动引擎…", 0L)
        }
    }

    fun getLanIpv4(): String? {
        return try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            var fallback: String? = null
            while (interfaces.hasMoreElements()) {
                val ni = interfaces.nextElement()
                if (!ni.isUp || ni.isLoopback) continue
                val addrs = ni.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (addr.isSiteLocalAddress) return ip
                        if (fallback == null) fallback = ip
                    }
                }
            }
            fallback
        } catch (_: Throwable) {
            null
        }
    }

    fun readLogTail(context: Context, maxBytes: Int = 16 * 1024): String {
        val file = logFile(context)
        if (!file.exists()) return "（暂无引擎日志）"
        return try {
            RandomAccessFile(file, "r").use { raf ->
                val len = raf.length()
                val start = (len - maxBytes).coerceAtLeast(0L)
                raf.seek(start)
                val buf = ByteArray((len - start).toInt())
                raf.readFully(buf)
                var text = String(buf, Charsets.UTF_8)
                if (start > 0) {
                    val nl = text.indexOf('\n')
                    if (nl in 0 until text.length - 1) text = text.substring(nl + 1)
                }
                text.ifBlank { "（日志为空）" }
            }
        } catch (t: Throwable) {
            "读取日志失败: ${t.message}"
        }
    }
}
