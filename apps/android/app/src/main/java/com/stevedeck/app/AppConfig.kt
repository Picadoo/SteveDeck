package com.stevedeck.app

import android.content.Context
import android.net.Uri
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

data class AndroidEngineConfig(
    val port: Int = BuildConfig.DEFAULT_ENGINE_PORT,
    val token: String,
    val lanEnabled: Boolean = false,
    val maxHeapMb: Int = 512,
    val mode: String = AppConfig.MODE_LOCAL,
    val fullMode: Boolean = true,
    val remoteUrl: String = "",
    val remoteToken: String = "",
    val batteryPromptDismissed: Boolean = false,
    val autoStartOnBoot: Boolean = true,
    val remoteTokensByOrigin: Map<String, String> = emptyMap(),
)

data class ParsedRemoteTarget(
    val baseUrl: String,
    val token: String,
)

data class EngineRuntimeState(
    val phase: String,
    val message: String,
    val updatedAt: Long,
)

object AppConfig {
    const val MODE_LOCAL = "local"
    const val MODE_REMOTE = "remote"
    private const val CONFIG_FILE = "android-config.json"
    private const val STATE_FILE = "engine-state.json"
    private const val CRASH_FILE = "engine-crash.json"
    private const val LOCAL_NONCE_FILE = "engine-local.nonce"
    private const val CRASH_WINDOW_MS = 5 * 60 * 1000L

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

    /** 标准化 Origin（小写 scheme://host:effectivePort），用于隔离不同远程实例与 WebView 白名单校验(P0-04 / P2-39)。 */
    fun normalizeOrigin(rawUrl: String): String? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return null
        val normalized = when {
            trimmed.startsWith("mcbot+https://", ignoreCase = true) ->
                "https://" + trimmed.substring("mcbot+https://".length)
            trimmed.startsWith("mcbot://", ignoreCase = true) ->
                "http://" + trimmed.substring("mcbot://".length)
            trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            else -> "http://$trimmed"
        }
        val uri = try { Uri.parse(normalized) } catch (_: Throwable) { return null }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val rawHost = uri.host?.trim()?.lowercase(Locale.US).orEmpty()
        if (rawHost.isEmpty()) return null
        val host = if (rawHost.contains(':') && !rawHost.startsWith("[")) "[$rawHost]" else rawHost
        val port = if (uri.port > 0) uri.port else if (scheme == "https") 443 else 80
        return "$scheme://$host:$port"
    }

    fun tokenForOrigin(cfg: AndroidEngineConfig, rawUrl: String): String {
        val origin = normalizeOrigin(rawUrl) ?: return ""
        cfg.remoteTokensByOrigin[origin]?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val curOrigin = normalizeOrigin(cfg.remoteUrl)
        if (curOrigin != null && curOrigin == origin) {
            return cfg.remoteToken.trim()
        }
        return ""
    }

    fun withRemoteTarget(cfg: AndroidEngineConfig, target: ParsedRemoteTarget): AndroidEngineConfig {
        val origin = normalizeOrigin(target.baseUrl)
        val map = cfg.remoteTokensByOrigin.toMutableMap()
        if (origin != null) {
            if (target.token.isNotBlank()) map[origin] = target.token.trim()
            else map.remove(origin)
        }
        return cfg.copy(
            mode = MODE_REMOTE,
            remoteUrl = target.baseUrl,
            remoteToken = target.token,
            remoteTokensByOrigin = map,
        )
    }

    fun randomChallenge(): String = randomHexToken(16)

    @Synchronized
    fun generateAndSaveLocalNonce(context: Context): String {
        val nonce = randomHexToken(24)
        val dest = File(context.filesDir, LOCAL_NONCE_FILE)
        val tmp = File(context.filesDir, "$LOCAL_NONCE_FILE.${Process.myPid()}.tmp")
        tmp.writeText(nonce, Charsets.UTF_8)
        if (!tmp.renameTo(dest)) {
            dest.writeText(nonce, Charsets.UTF_8)
            tmp.delete()
        }
        return nonce
    }

    fun readLocalNonce(context: Context): String? {
        return try {
            val file = File(context.filesDir, LOCAL_NONCE_FILE)
            if (!file.exists()) return null
            file.readText(Charsets.UTF_8).trim().takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
    }

    fun hmacSha256Hex(secret: String, message: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        val digest = mac.doFinal(message.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) sb.append(String.format("%02x", b))
        return sb.toString()
    }

    @Synchronized
    fun load(context: Context): AndroidEngineConfig {
        val file = File(context.filesDir, CONFIG_FILE)
        if (file.exists()) {
            try {
                val j = JSONObject(file.readText(Charsets.UTF_8))
                val port = j.optInt("port", BuildConfig.DEFAULT_ENGINE_PORT).coerceIn(1024, 65535)
                val token = j.optString("token", "").trim().ifEmpty { randomHexToken() }
                val lan = j.optBoolean("lanEnabled", false)
                val heap = j.optInt("maxHeapMb", 512).coerceIn(192, 2048)
                val rawMode = j.optString("mode", MODE_LOCAL).trim()
                val fullMode = j.optBoolean("fullMode", true)
                val remoteUrl = j.optString("remoteUrl", "").trim()
                val remoteToken = j.optString("remoteToken", "").trim()
                val batteryPromptDismissed = j.optBoolean("batteryPromptDismissed", false)
                val autoStartOnBoot = j.optBoolean("autoStartOnBoot", true)
                val tokensMap = mutableMapOf<String, String>()
                val mapObj = j.optJSONObject("remoteTokensByOrigin")
                if (mapObj != null) {
                    val keys = mapObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = mapObj.optString(k, "").trim()
                        val normKey = normalizeOrigin(k) ?: k
                        if (v.isNotEmpty()) tokensMap[normKey] = v
                    }
                }
                if (remoteUrl.isNotEmpty() && remoteToken.isNotEmpty()) {
                    normalizeOrigin(remoteUrl)?.let { origin ->
                        if (!tokensMap.containsKey(origin)) tokensMap[origin] = remoteToken
                    }
                }
                val mode = if (rawMode == MODE_REMOTE && remoteUrl.isNotEmpty()) MODE_REMOTE else MODE_LOCAL
                val cfg = AndroidEngineConfig(port, token, lan, heap, mode, fullMode, remoteUrl, remoteToken, batteryPromptDismissed, autoStartOnBoot, tokensMap)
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
        val tokensJson = JSONObject()
        for ((k, v) in cfg.remoteTokensByOrigin) {
            if (v.isNotBlank()) tokensJson.put(k, v)
        }
        val j = JSONObject().apply {
            put("port", cfg.port)
            put("token", cfg.token)
            put("lanEnabled", cfg.lanEnabled)
            put("maxHeapMb", cfg.maxHeapMb)
            put("mode", cfg.mode)
            put("fullMode", cfg.fullMode)
            put("remoteUrl", cfg.remoteUrl)
            put("remoteToken", cfg.remoteToken)
            put("batteryPromptDismissed", cfg.batteryPromptDismissed)
            put("autoStartOnBoot", cfg.autoStartOnBoot)
            put("remoteTokensByOrigin", tokensJson)
        }
        val dest = File(context.filesDir, CONFIG_FILE)
        val tmp = File(context.filesDir, "$CONFIG_FILE.${Process.myPid()}.tmp")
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
            val tmp = File(context.filesDir, "$STATE_FILE.${Process.myPid()}.tmp")
            tmp.writeText(j.toString(), Charsets.UTF_8)
            if (!tmp.renameTo(dest)) {
                dest.writeText(j.toString(), Charsets.UTF_8)
                tmp.delete()
            }
        } catch (_: Throwable) {
        }
    }

    @Synchronized
    fun appendLog(context: Context, tag: String, message: String, error: Throwable? = null) {
        try {
            val file = logFile(context)
            val append = !(file.exists() && file.length() > 2L * 1024L * 1024L)
            val ts = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(Date())
            val sb = StringBuilder().append('[').append(ts).append("] [").append(tag).append("] ").append(message).append('\n')
            if (error != null) {
                sb.append(error.stackTraceToString()).append('\n')
            }
            FileOutputStream(file, append).use { fos ->
                fos.write(sb.toString().toByteArray(Charsets.UTF_8))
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

    @Synchronized
    fun recordEngineCrash(context: Context): Int {
        return try {
            val file = File(context.filesDir, CRASH_FILE)
            val now = System.currentTimeMillis()
            val kept = JSONArray()
            if (file.exists()) {
                val old = JSONArray(file.readText(Charsets.UTF_8))
                for (i in 0 until old.length()) {
                    val ts = old.optLong(i, 0L)
                    if (ts > 0L && now - ts in 0L..CRASH_WINDOW_MS) {
                        kept.put(ts)
                    }
                }
            }
            kept.put(now)
            val tmp = File(context.filesDir, "$CRASH_FILE.${Process.myPid()}.tmp")
            tmp.writeText(kept.toString(), Charsets.UTF_8)
            if (!tmp.renameTo(file)) {
                file.writeText(kept.toString(), Charsets.UTF_8)
                tmp.delete()
            }
            kept.length()
        } catch (_: Throwable) {
            1
        }
    }

    @Synchronized
    fun resetEngineCrashBudget(context: Context) {
        try {
            val file = File(context.filesDir, CRASH_FILE)
            if (file.exists()) file.delete()
        } catch (_: Throwable) {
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

    /**
     * 解析远程引擎地址/连接串/二维码内容：
     * - Docker/引擎网页二维码：http(s)://host:port/#mcbot=mcbot%3A%2F%2F...
     * - 连接串：mcbot://host:port?token=xxx 或 mcbot+https://host:port?token=xxx
     * - 普通地址：http(s)://host:port 或 host:port（配合 fallbackToken）
     */
    fun parseRemoteInput(
        rawInput: String,
        fallbackToken: String = "",
        fallbackOrigin: String? = null,
    ): ParsedRemoteTarget? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) return null
        val fallback = fallbackToken.trim()

        // 1. 网页二维码带 #mcbot= 载荷：递归解析内置连接串
        val hashIdx = trimmed.indexOf("#")
        if (hashIdx >= 0) {
            val fragment = trimmed.substring(hashIdx + 1)
            val m = Regex("(?:^|&)mcbot=([^&]+)").find(fragment)
            if (m != null) {
                val decoded = try {
                    URLDecoder.decode(m.groupValues[1], "UTF-8")
                } catch (_: Throwable) {
                    m.groupValues[1]
                }
                val parsed = parseRemoteInput(decoded, fallback, fallbackOrigin)
                if (parsed != null) return parsed
            }
        }

        val allowFallbackFor = { baseUrl: String ->
            if (fallback.isEmpty()) ""
            else if (fallbackOrigin == null || normalizeOrigin(baseUrl) == fallbackOrigin) fallback
            else ""
        }

        // 2. mcbot:// 或 mcbot+https:// 连接串
        if (trimmed.startsWith("mcbot://", ignoreCase = true) ||
            trimmed.startsWith("mcbot+https://", ignoreCase = true)
        ) {
            val isHttps = trimmed.startsWith("mcbot+https://", ignoreCase = true)
            val normalized = if (isHttps) {
                "https://" + trimmed.substring("mcbot+https://".length)
            } else {
                "http://" + trimmed.substring("mcbot://".length)
            }
            val uri = Uri.parse(normalized)
            val host = uri.host?.trim().orEmpty()
            if (host.isEmpty()) return null
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
            val pathPart = uri.encodedPath?.trimEnd('/').orEmpty()
            val scheme = if (isHttps) "https" else "http"
            val baseUrl = "$scheme://$host$portPart$pathPart"
            val tok = uri.getQueryParameter("token")?.trim().orEmpty().ifEmpty { allowFallbackFor(baseUrl) }
            return ParsedRemoteTarget(baseUrl, tok)
        }

        // 3. 普通 URL 或 host:port
        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)
        ) {
            trimmed
        } else {
            "http://$trimmed"
        }
        val uri = Uri.parse(withScheme)
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) return null
        val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val pathPart = uri.encodedPath?.trimEnd('/').orEmpty()
        val baseUrl = "$scheme://$host$portPart$pathPart"
        val tok = uri.getQueryParameter("token")?.trim().orEmpty().ifEmpty { allowFallbackFor(baseUrl) }
        return ParsedRemoteTarget(baseUrl, tok)
    }

    /** 构造带 #mcbot= 自动配对参数的 WebView 目标地址（兼容 http 与 https）。 */
    fun buildViewerUrl(baseUrl: String, token: String, localEmbedded: Boolean = false): String {
        val cleanBase = baseUrl.trim().trimEnd('/')
        if (token.isBlank()) {
            return if (localEmbedded) "$cleanBase/#local=1" else "$cleanBase/"
        }
        val connStr = when {
            cleanBase.startsWith("https://", ignoreCase = true) ->
                "mcbot+https://${cleanBase.substring(8)}?token=$token"
            cleanBase.startsWith("http://", ignoreCase = true) ->
                "mcbot://${cleanBase.substring(7)}?token=$token"
            else ->
                "mcbot://$cleanBase?token=$token"
        }
        val localSuffix = if (localEmbedded) "&local=1" else ""
        return "$cleanBase/#mcbot=${URLEncoder.encode(connStr, "UTF-8")}$localSuffix"
    }
}
