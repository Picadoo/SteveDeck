package com.stevedeck.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : Activity() {

    companion object {
        private const val REQ_FILE_CHOOSER = 2001
        private const val REQ_POST_NOTIFICATIONS = 2002
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val bootGeneration = AtomicInteger(0)

    private lateinit var webView: WebView
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var loadingTitle: TextView
    private lateinit var loadingDetail: TextView
    private lateinit var loadingActionRow: LinearLayout
    private lateinit var statusDot: View
    private lateinit var statusLabel: TextView
    private lateinit var lanButton: TextView

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var uiLoaded = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotificationPermissionIfNeeded()
        setContentView(buildRootView())
        startAndConnectEngine()
    }

    override fun onStart() {
        super.onStart()
        if (this::webView.isInitialized) {
            // 回到前台恢复 WebView 渲染与 JS 定时器（后台挂机期间被冻结以省电/省 CPU）
            webView.resumeTimers()
            webView.onResume()
        }
    }

    override fun onStop() {
        if (this::webView.isInitialized) {
            // 退到后台冻结 WebView 渲染/定时器，不占用前台 CPU；独立 :engine 进程不受影响继续 7x24 挂机
            webView.onPause()
            webView.pauseTimers()
        }
        super.onStop()
    }

    override fun onDestroy() {
        bootGeneration.incrementAndGet()
        mainHandler.removeCallbacksAndMessages(null)
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        if (this::webView.isInitialized) {
            try {
                webView.stopLoading()
                webView.loadUrl("about:blank")
                webView.destroy()
            } catch (_: Throwable) {
            }
        }
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && uiLoaded && webView.canGoBack()) {
            webView.goBack()
            return
        }
        // 返回桌面而不杀后台挂机引擎
        moveTaskToBack(true)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE_CHOOSER) {
            val cb = fileChooserCallback
            fileChooserCallback = null
            if (cb == null) return
            val uris = if (resultCode == RESULT_OK && data != null) {
                val clip = data.clipData
                when {
                    clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                    data.data != null -> arrayOf(data.data!!)
                    else -> null
                }
            } else {
                null
            }
            cb.onReceiveValue(uris)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
            }
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildRootView(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0D1117"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        // 顶部精简原生控制栏（40dp）：云手机一键看状态 / 开局域网控制 / 看日志 / 重启 / 停止
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#161B22"))
            setPadding(dp(10), dp(4), dp(8), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(40),
            )
        }

        statusDot = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply {
                marginEnd = dp(6)
            }
            background = circleDrawable("#E3B341")
        }
        statusLabel = TextView(this).apply {
            text = "引擎启动中"
            textSize = 12f
            setTextColor(Color.parseColor("#E6EDF3"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            maxLines = 1
        }

        lanButton = makePillButton("局域网") { showLanDialog() }
        val logButton = makePillButton("日志") { showLogDialog() }
        val restartButton = makePillButton("重启") { confirmRestartEngine() }
        val stopButton = makePillButton("停止", danger = true) { confirmStopAndExit() }

        topBar.addView(statusDot)
        topBar.addView(statusLabel)
        topBar.addView(lanButton)
        topBar.addView(logButton)
        topBar.addView(restartButton)
        topBar.addView(stopButton)
        root.addView(topBar)

        val divider = View(this).apply {
            setBackgroundColor(Color.parseColor("#30363D"))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 1)
        }
        root.addView(divider)

        val contentFrame = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0D1117"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                mediaPlaybackRequiresUserGesture = false
                setSupportZoom(false)
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    val host = uri.host ?: ""
                    // 外部文档/链接交给系统浏览器；本机引擎地址留在 WebView 内
                    if (host == "127.0.0.1" || host == "localhost") return false
                    if (uri.scheme == "http" || uri.scheme == "https") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                            return true
                        } catch (_: Throwable) {
                        }
                    }
                    return false
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?,
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    return try {
                        val intent = fileChooserParams?.createIntent()
                            ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                                addCategory(Intent.CATEGORY_OPENABLE)
                                type = "*/*"
                            }
                        @Suppress("DEPRECATION")
                        startActivityForResult(intent, REQ_FILE_CHOOSER)
                        true
                    } catch (_: Throwable) {
                        fileChooserCallback = null
                        false
                    }
                }
            }
        }
        contentFrame.addView(webView)

        loadingOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0D1117"))
            setPadding(dp(24), dp(24), dp(24), dp(24))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        val spinner = ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40)).apply {
                bottomMargin = dp(16)
            }
        }
        loadingTitle = TextView(this).apply {
            text = "正在启动 SteveDeck 挂机引擎…"
            textSize = 16f
            setTextColor(Color.parseColor("#E6EDF3"))
            gravity = Gravity.CENTER
        }
        loadingDetail = TextView(this).apply {
            text = "首次打开会解压内置引擎，约需 2~5 秒"
            textSize = 12f
            setTextColor(Color.parseColor("#8B949E"))
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, dp(16))
        }
        loadingActionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            visibility = View.GONE
            addView(makePillButton("重试启动") { startAndConnectEngine() })
            addView(makePillButton("查看日志") { showLogDialog() })
        }

        loadingOverlay.addView(spinner)
        loadingOverlay.addView(loadingTitle)
        loadingOverlay.addView(loadingDetail)
        loadingOverlay.addView(loadingActionRow)
        contentFrame.addView(loadingOverlay)

        root.addView(contentFrame)
        refreshLanButtonStyle()
        return root
    }

    private fun makePillButton(text: String, danger: Boolean = false, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            this.text = text
            textSize = 11f
            setTextColor(Color.parseColor(if (danger) "#FF7B72" else "#C9D1D9"))
            setPadding(dp(8), dp(4), dp(8), dp(4))
            background = pillDrawable(if (danger) "#3D1F24" else "#21262D")
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(6)
            }
            setOnClickListener { onClick() }
        }
    }

    private fun circleDrawable(hex: String): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor(hex))
    }

    private fun pillDrawable(hex: String): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(6).toFloat()
        setColor(Color.parseColor(hex))
    }

    private fun refreshLanButtonStyle() {
        val cfg = AppConfig.load(this)
        if (cfg.lanEnabled) {
            lanButton.text = "局域网:开"
            lanButton.setTextColor(Color.parseColor("#3FB950"))
            lanButton.background = pillDrawable("#163022")
        } else {
            lanButton.text = "局域网"
            lanButton.setTextColor(Color.parseColor("#C9D1D9"))
            lanButton.background = pillDrawable("#21262D")
        }
    }

    private fun startAndConnectEngine() {
        val gen = bootGeneration.incrementAndGet()
        val startAt = System.currentTimeMillis()
        uiLoaded = false
        val cfg = AppConfig.load(this)
        refreshLanButtonStyle()

        // 覆盖上次可能残留的 error 状态，避免新 :engine 进程尚未写入状态前轮询误判为本次启动失败
        AppConfig.writeState(this, "starting", "正在启动本地挂机引擎…")

        statusDot.background = circleDrawable("#E3B341")
        statusLabel.text = "引擎启动中…"
        loadingTitle.text = "正在启动 SteveDeck 挂机引擎…"
        loadingDetail.text = "首次打开会解压内置引擎，约需 2~5 秒"
        loadingActionRow.visibility = View.GONE
        loadingOverlay.visibility = View.VISIBLE

        EngineService.start(this)

        Thread({
            val healthUrl = URL("http://127.0.0.1:${cfg.port}/health")
            val deadline = System.currentTimeMillis() + 60_000L

            while (bootGeneration.get() == gen && System.currentTimeMillis() < deadline) {
                val state = AppConfig.readState(this)
                if (state.phase == "error" && state.updatedAt >= startAt) {
                    mainHandler.post {
                        if (bootGeneration.get() != gen) return@post
                        statusDot.background = circleDrawable("#F85149")
                        statusLabel.text = "启动异常"
                        loadingTitle.text = "本地引擎启动失败"
                        loadingDetail.text = state.message
                        loadingActionRow.visibility = View.VISIBLE
                    }
                    return@Thread
                }

                mainHandler.post {
                    if (bootGeneration.get() != gen) return@post
                    loadingDetail.text = state.message
                }

                if (probeHealth(healthUrl)) {
                    val connStr = "mcbot://127.0.0.1:${cfg.port}?token=${cfg.token}"
                    val targetUrl = "http://127.0.0.1:${cfg.port}/#mcbot=${URLEncoder.encode(connStr, "UTF-8")}"
                    mainHandler.post {
                        if (bootGeneration.get() != gen) return@post
                        uiLoaded = true
                        statusDot.background = circleDrawable("#3FB950")
                        statusLabel.text = if (cfg.lanEnabled) {
                            "运行中 · ${AppConfig.getLanIpv4() ?: "局域网"}:${cfg.port}"
                        } else {
                            "运行中 · 本机:${cfg.port}"
                        }
                        loadingOverlay.visibility = View.GONE
                        webView.loadUrl(targetUrl)
                    }
                    return@Thread
                }

                try {
                    Thread.sleep(350)
                } catch (_: InterruptedException) {
                    return@Thread
                }
            }

            if (bootGeneration.get() == gen) {
                mainHandler.post {
                    statusDot.background = circleDrawable("#F85149")
                    statusLabel.text = "启动超时"
                    loadingTitle.text = "等待引擎就绪超时"
                    loadingDetail.text = "请点击「查看日志」检查原因，或点「重试启动」"
                    loadingActionRow.visibility = View.VISIBLE
                }
            }
        }, "stevedeck-health-poll").start()
    }

    private fun probeHealth(url: URL): Boolean {
        return try {
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 600
                readTimeout = 600
                requestMethod = "GET"
            }
            val ok = conn.responseCode == 200
            conn.disconnect()
            ok
        } catch (_: Throwable) {
            false
        }
    }

    private fun showLanDialog() {
        val cfg = AppConfig.load(this)
        val ip = AppConfig.getLanIpv4() ?: "127.0.0.1"
        val webUrl = "http://$ip:${cfg.port}/"
        val connStr = "mcbot://$ip:${cfg.port}?token=${cfg.token}"

        val msg = if (cfg.lanEnabled) {
            "当前已开启局域网访问（监听 0.0.0.0:${cfg.port}）。\n\n" +
                "电脑/主力机浏览器打开：\n$webUrl\n\n" +
                "连接串：\n$connStr\n\n" +
                "关闭后仅本机（127.0.0.1）可访问。"
        } else {
            "当前仅允许本机访问（127.0.0.1:${cfg.port}，最安全）。\n\n" +
                "开启局域网访问后，可在同一 Wi-Fi 的电脑或主力机浏览器直接遥控这台手机上的机器人。\n" +
                "切换开关会自动重启本地引擎。"
        }

        val builder = AlertDialog.Builder(this)
            .setTitle("局域网远程控制")
            .setMessage(msg)
            .setPositiveButton(if (cfg.lanEnabled) "关闭局域网并重启" else "开启局域网并重启") { _, _ ->
                AppConfig.save(this, cfg.copy(lanEnabled = !cfg.lanEnabled))
                restartEngineNow()
            }
            .setNegativeButton("取消", null)

        if (cfg.lanEnabled) {
            builder.setNeutralButton("复制连接串") { _, _ ->
                copyToClipboard("SteveDeck 连接串", connStr)
            }
        }
        builder.show()
    }

    private fun showLogDialog() {
        val logText = AppConfig.readLogTail(this)
        val tv = TextView(this).apply {
            text = logText
            textSize = 11f
            typeface = Typeface.MONOSPACE
            setTextColor(Color.parseColor("#E6EDF3"))
            setPadding(dp(12), dp(12), dp(12), dp(12))
            setTextIsSelectable(true)
        }
        val scroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#0D1117"))
            addView(tv)
            post { fullScroll(View.FOCUS_DOWN) }
        }
        AlertDialog.Builder(this)
            .setTitle("引擎日志 (engine.log)")
            .setView(scroll)
            .setPositiveButton("复制日志") { _, _ -> copyToClipboard("SteveDeck 日志", logText) }
            .setNeutralButton("刷新") { _, _ -> showLogDialog() }
            .setNegativeButton("关闭", null)
            .show()
    }

    private fun confirmRestartEngine() {
        AlertDialog.Builder(this)
            .setTitle("重启本地引擎")
            .setMessage("重启会暂时断开当前所有挂机机器人，随后自动重新拉起。")
            .setPositiveButton("重启") { _, _ -> restartEngineNow() }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun restartEngineNow() {
        bootGeneration.incrementAndGet()
        EngineService.stop(this)
        statusDot.background = circleDrawable("#E3B341")
        statusLabel.text = "正在重启…"
        loadingOverlay.visibility = View.VISIBLE
        loadingTitle.text = "正在重启本地挂机引擎…"
        loadingDetail.text = "正在清理旧引擎进程…"
        loadingActionRow.visibility = View.GONE
        mainHandler.postDelayed({
            startAndConnectEngine()
        }, 700)
    }

    private fun confirmStopAndExit() {
        AlertDialog.Builder(this)
            .setTitle("停止挂机并退出")
            .setMessage("确定停止后台挂机引擎吗？所有机器人将下线。如果只是想后台挂机，直接按 Home 或返回键即可。")
            .setPositiveButton("停止并退出") { _, _ ->
                bootGeneration.incrementAndGet()
                EngineService.stop(this)
                finishAndRemoveTask()
            }
            .setNegativeButton("继续挂机", null)
            .show()
    }

    private fun copyToClipboard(label: String, text: String) {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(label, text))
        Toast.makeText(this, "已复制", Toast.LENGTH_SHORT).show()
    }
}
