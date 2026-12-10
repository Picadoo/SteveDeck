package com.stevedeck.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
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
import android.os.PowerManager
import android.provider.Settings
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : Activity() {

    private enum class LocalProbeResult { VERIFIED, UNREACHABLE, PORT_OCCUPIED_UNKNOWN }

    companion object {
        private const val REQ_FILE_CHOOSER = 2001
        private const val REQ_POST_NOTIFICATIONS = 2002
        private const val REQ_QR_SCAN = 2003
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

    // 本机模式按钮组
    private lateinit var toRemoteButton: TextView
    private lateinit var lanButton: TextView
    private lateinit var logButton: TextView
    private lateinit var restartButton: TextView
    private lateinit var stopButton: TextView

    // 远程查看器模式按钮组
    private lateinit var toLocalButton: TextView
    private lateinit var scanButton: TextView
    private lateinit var editRemoteButton: TextView

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var uiLoaded = false
    private var pageReady = false
    private var forceEngineStart = false
    private var batteryDialogShownThisSession = false
    @Volatile
    private var allowedWebOrigin: String? = null
    @Volatile
    private var allowedLocalOrigin: String? = null
    @Volatile
    private var allowedLocalhostOrigin: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotificationPermissionIfNeeded()
        setContentView(buildRootView())
        val pendingLink = extractIncomingTarget(intent)

        // 待首帧窗口附着后再按当前模式启动（本机引擎或远程查看器），避免部分 Android 12+ 机型在 onCreate 竞态拦截 FGS
        window.decorView.post {
            if (!isFinishing && !isDestroyed) {
                bootByCurrentMode()
                if (pendingLink != null) {
                    confirmIncomingLink(pendingLink)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        val linkTarget = extractIncomingTarget(intent)
        if (linkTarget != null) {
            confirmIncomingLink(linkTarget)
        }
    }

    override fun onStart() {
        super.onStart()
        if (this::webView.isInitialized) {
            // 回到前台恢复 WebView 渲染与 JS 定时器（后台挂机期间被冻结以省电/省 CPU）
            webView.resumeTimers()
            webView.onResume()
            if (uiLoaded) {
                val cfg = AppConfig.load(this)
                if (cfg.mode == AppConfig.MODE_LOCAL) {
                    val genAtCheck = bootGeneration.get()
                    Thread({
                        val probe = probeLocalEngine(cfg.port, timeoutMs = 800)
                        mainHandler.post {
                            if (isFinishing || isDestroyed || bootGeneration.get() != genAtCheck) return@post
                            if (probe == LocalProbeResult.VERIFIED) {
                                dispatchResumeToUi()
                            } else {
                                // 本机引擎被系统回收、停止或端口异常：重新验证并拉起
                                AppConfig.appendLog(this, "MainActivity", "回到前台检测到本地引擎未运行 ($probe)，重新检测拉起")
                                startAndConnectEngine()
                            }
                        }
                    }, "stevedeck-resume-check").start()
                } else {
                    dispatchResumeToUi()
                }
            }
        }
    }

    private fun dispatchResumeToUi() {
        // 通知 UI 立刻做一次连接自愈：后台冻结期间 socket.io 心跳/重连定时器可能停摆，
        // 而独立 :engine 进程一直在后台挂机——不主动踢一下界面会卡在「正在重连」。
        if (uiLoaded && pageReady && this::webView.isInitialized) {
            webView.post {
                try {
                    webView.evaluateJavascript(
                        "window.dispatchEvent(new Event('stevedeck:resume'))",
                        null,
                    )
                } catch (_: Throwable) {
                }
            }
        }
    }

    override fun onStop() {
        if (this::webView.isInitialized) {
            // 退到后台冻结 WebView 渲染/定时器，不占用前台 CPU；本机模式下独立 :engine 进程不受影响继续 7x24 挂机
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
            val list = try {
                webView.copyBackForwardList()
            } catch (_: Throwable) {
                null
            }
            val prevUrl = if (list != null && list.currentIndex > 0) {
                list.getItemAtIndex(list.currentIndex - 1)?.url
            } else {
                null
            }
            if (!prevUrl.isNullOrBlank() && prevUrl != "about:blank") {
                webView.goBack()
                return
            }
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
            return
        }
        if (requestCode == REQ_QR_SCAN && resultCode == RESULT_OK && data != null) {
            val raw = data.getStringExtra(QrScanActivity.EXTRA_QR_TEXT).orEmpty()
            val parsed = AppConfig.parseRemoteInput(raw)
            if (parsed == null) {
                Toast.makeText(this, "未识别到有效的 SteveDeck 连接地址", Toast.LENGTH_LONG).show()
                return
            }
            saveAndConnectRemote(parsed)
        }
    }

    /** 解析外部通过 mcbot:// 或 mcbot+https:// 唤起本 App 的深度链接，仅提取目标不直接修改本地模式(P2-39)。 */
    private fun extractIncomingTarget(intent: Intent?): ParsedRemoteTarget? {
        val dataStr = intent?.dataString?.trim().orEmpty()
        if (dataStr.isEmpty()) return null
        return AppConfig.parseRemoteInput(dataStr)
    }

    private fun confirmIncomingLink(target: ParsedRemoteTarget) {
        val cur = AppConfig.load(this)
        val extraHint = if (cur.mode == AppConfig.MODE_LOCAL) {
            "\n\n将先探测该远程地址可用性；确认连通后才会切换模式并停止本机挂机引擎。"
        } else {
            "\n\n将先探测该远程地址可用性后再切换页面。"
        }
        AlertDialog.Builder(this)
            .setTitle("切换到外部传入的远程引擎？")
            .setMessage("目标地址：\n${target.baseUrl}$extraHint")
            .setPositiveButton("验证并切换") { _, _ ->
                saveAndConnectRemote(target)
            }
            .setNegativeButton("忽略", null)
            .show()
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

        // 顶部精简原生控制栏（40dp）：支持「本机挂机」与「远程查看器（Docker/电脑/扫码）」双模式自由切换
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
            text = "初始化中…"
            textSize = 12f
            setTextColor(Color.parseColor("#E6EDF3"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        val onStatusClick = View.OnClickListener {
            if (AppConfig.load(this).mode == AppConfig.MODE_LOCAL) {
                showKeepAliveDialog()
            }
        }
        statusDot.setOnClickListener(onStatusClick)
        statusLabel.setOnClickListener(onStatusClick)

        toRemoteButton = makePillButton("模式") { showModeDialog() }
        lanButton = makePillButton("局域网") { showLanDialog() }
        logButton = makePillButton("日志") { showLogDialog() }
        restartButton = makePillButton("重启") { confirmRestartEngine() }
        stopButton = makePillButton("停止", danger = true) { confirmStopAndExit() }

        toLocalButton = makePillButton("切本机") { switchToLocalMode() }
        scanButton = makePillButton("扫码") { launchQrScanner() }
        editRemoteButton = makePillButton("换远程") { showRemoteDialog() }

        topBar.addView(statusDot)
        topBar.addView(statusLabel)
        topBar.addView(toRemoteButton)
        topBar.addView(lanButton)
        topBar.addView(logButton)
        topBar.addView(restartButton)
        topBar.addView(stopButton)
        topBar.addView(toLocalButton)
        topBar.addView(scanButton)
        topBar.addView(editRemoteButton)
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
                private fun isAllowedAppOrigin(urlStr: String?): Boolean {
                    val reqOrigin = urlStr?.let { AppConfig.normalizeOrigin(it) } ?: return false
                    if (reqOrigin == allowedLocalOrigin || reqOrigin == allowedLocalhostOrigin) return true
                    return allowedWebOrigin != null && reqOrigin == allowedWebOrigin
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return true
                    val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
                    // P2-39：严格放行 http/https 且完整匹配已授权 Origin（含 scheme+host+port）；其余协议一律拦截
                    if (scheme != "http" && scheme != "https") {
                        return true
                    }
                    if (isAllowedAppOrigin(uri.toString())) {
                        return false
                    }
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Throwable) {
                    }
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (url.isNullOrBlank() || url == "about:blank") return
                    // 页面（React UI）加载完成：后续回到前台时才能安全注入 stevedeck:resume 自愈事件
                    if (isAllowedAppOrigin(url)) {
                        pageReady = true
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?,
                ) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true) {
                        val desc = error?.description?.toString() ?: "未知错误"
                        AppConfig.appendLog(
                            this@MainActivity,
                            "WebView",
                            "页面加载失败 (${error?.errorCode}): $desc url=${request.url}",
                        )
                        val cfg = AppConfig.load(this@MainActivity)
                        if (cfg.mode == AppConfig.MODE_REMOTE) {
                            mainHandler.post {
                                statusDot.background = circleDrawable("#F85149")
                                statusLabel.text = "远程不可达"
                                loadingTitle.text = "无法打开远程引擎"
                                loadingDetail.text = "${cfg.remoteUrl}\n$desc\n\n请检查 Docker/服务器是否运行且手机与引擎网络互通"
                                rebuildLoadingActions(isRemote = true)
                                loadingActionRow.visibility = View.VISIBLE
                                loadingOverlay.visibility = View.VISIBLE
                            }
                        }
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    if (consoleMessage != null && consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        AppConfig.appendLog(
                            this@MainActivity,
                            "WebConsole",
                            "${consoleMessage.message()} (${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})",
                        )
                    }
                    return super.onConsoleMessage(consoleMessage)
                }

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
            text = "正在启动 SteveDeck…"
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
        }
        val actionScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            addView(loadingActionRow)
        }

        loadingOverlay.addView(spinner)
        loadingOverlay.addView(loadingTitle)
        loadingOverlay.addView(loadingDetail)
        loadingOverlay.addView(actionScroll)
        contentFrame.addView(loadingOverlay)

        root.addView(contentFrame)
        refreshTopBarByConfig(AppConfig.load(this))
        return root
    }

    private fun rebuildLoadingActions(isRemote: Boolean) {
        loadingActionRow.removeAllViews()
        if (isRemote) {
            loadingActionRow.addView(makePillButton("重试连接") { bootByCurrentMode() })
            loadingActionRow.addView(makePillButton("扫码重连") { launchQrScanner() })
            loadingActionRow.addView(makePillButton("修改地址") { showRemoteDialog() })
            loadingActionRow.addView(makePillButton("切回本机") { switchToLocalMode() })
        } else {
            loadingActionRow.addView(makePillButton("重试启动") { startAndConnectEngine() })
            loadingActionRow.addView(makePillButton("连远程/Docker") { showRemoteDialog() })
            loadingActionRow.addView(makePillButton("查看日志") { showLogDialog() })
        }
    }

    private fun makePillButton(text: String, danger: Boolean = false, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            this.text = text
            textSize = 11f
            maxLines = 1
            setTextColor(Color.parseColor(if (danger) "#FF7B72" else "#C9D1D9"))
            setPadding(dp(6), dp(4), dp(6), dp(4))
            background = pillDrawable(if (danger) "#3D1F24" else "#21262D")
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(4)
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

    private fun refreshTopBarByConfig(cfg: AndroidEngineConfig) {
        val isRemote = cfg.mode == AppConfig.MODE_REMOTE && cfg.remoteUrl.isNotBlank()
        toRemoteButton.visibility = if (isRemote) View.GONE else View.VISIBLE
        lanButton.visibility = if (isRemote) View.GONE else View.VISIBLE
        logButton.visibility = if (isRemote) View.GONE else View.VISIBLE
        restartButton.visibility = if (isRemote) View.GONE else View.VISIBLE
        stopButton.visibility = if (isRemote) View.GONE else View.VISIBLE

        toLocalButton.visibility = if (isRemote) View.VISIBLE else View.GONE
        scanButton.visibility = if (isRemote) View.VISIBLE else View.GONE
        editRemoteButton.visibility = if (isRemote) View.VISIBLE else View.GONE

        if (!isRemote) {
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
    }

    private fun bootByCurrentMode() {
        val cfg = AppConfig.load(this)
        refreshTopBarByConfig(cfg)
        if (cfg.mode == AppConfig.MODE_REMOTE && cfg.remoteUrl.isNotBlank()) {
            connectRemoteViewer(cfg)
        } else {
            startAndConnectEngine()
        }
    }

    /** 远程查看器模式：先校验目标远程引擎可用，再切模式、停本机服务并加载 WebView（P2-39）。 */
    private fun connectRemoteViewer(cfg: AndroidEngineConfig, targetOverride: ParsedRemoteTarget? = null, forceSwitch: Boolean = false) {
        val gen = bootGeneration.incrementAndGet()
        val target = targetOverride ?: ParsedRemoteTarget(cfg.remoteUrl, cfg.remoteToken)
        val wasLocalMode = cfg.mode == AppConfig.MODE_LOCAL
        val targetOrigin = AppConfig.normalizeOrigin(target.baseUrl)
        val remoteUri = Uri.parse(target.baseUrl)
        val hostLabel = buildString {
            append(remoteUri.host ?: target.baseUrl)
            if (remoteUri.port > 0) append(":${remoteUri.port}")
        }

        if (targetOverride == null || forceSwitch) {
            uiLoaded = false
            pageReady = false
            allowedWebOrigin = targetOrigin
            allowedLocalOrigin = null
            allowedLocalhostOrigin = null
            EngineService.stop(this)

            statusDot.background = circleDrawable("#58A6FF")
            statusLabel.text = "连接远程 · $hostLabel"
            loadingTitle.text = "正在连接远程引擎…"
            loadingDetail.text = target.baseUrl
            rebuildLoadingActions(isRemote = true)
            loadingActionRow.visibility = View.GONE
            loadingOverlay.visibility = View.VISIBLE
        } else {
            Toast.makeText(this, "正在验证远程引擎 $hostLabel…", Toast.LENGTH_SHORT).show()
        }

        val targetUrl = AppConfig.buildViewerUrl(target.baseUrl, target.token)
        Thread({
            val ok = try {
                probeRemoteHealth(URL("${target.baseUrl.trimEnd('/')}/health"), timeoutMs = 2500)
            } catch (_: Throwable) {
                false
            }
            mainHandler.post {
                if (bootGeneration.get() != gen) return@post
                if (targetOverride != null && !forceSwitch) {
                    if (!ok) {
                        AlertDialog.Builder(this)
                            .setTitle("远程引擎未响应")
                            .setMessage("无法验证目标地址：\n${target.baseUrl}\n\n" +
                                if (wasLocalMode) "已保留当前本机挂机服务继续运行。" else "当前远程页面保持不变。")
                            .setPositiveButton("仍强制切换") { _, _ ->
                                val nextCfg = AppConfig.withRemoteTarget(AppConfig.load(this), target)
                                AppConfig.save(this, nextCfg)
                                refreshTopBarByConfig(nextCfg)
                                connectRemoteViewer(nextCfg, targetOverride = null, forceSwitch = true)
                            }
                            .setNegativeButton("取消", null)
                            .show()
                        return@post
                    }
                    val nextCfg = AppConfig.withRemoteTarget(AppConfig.load(this), target)
                    AppConfig.save(this, nextCfg)
                    refreshTopBarByConfig(nextCfg)
                    EngineService.stop(this)
                    allowedWebOrigin = targetOrigin
                    allowedLocalOrigin = null
                    allowedLocalhostOrigin = null
                }

                uiLoaded = true
                pageReady = false
                statusDot.background = circleDrawable(if (ok) "#3FB950" else "#E3B341")
                statusLabel.text = "远程 · $hostLabel"
                loadingOverlay.visibility = View.GONE
                webView.stopLoading()
                webView.loadUrl("about:blank")
                webView.loadUrl(targetUrl)
            }
        }, "stevedeck-remote-probe").start()
    }

    private fun applyLocalConnectedUi(cfg: AndroidEngineConfig, targetUrl: String) {
        uiLoaded = true
        pageReady = false
        allowedWebOrigin = null
        allowedLocalOrigin = "http://127.0.0.1:${cfg.port}"
        allowedLocalhostOrigin = "http://localhost:${cfg.port}"
        statusDot.background = circleDrawable("#3FB950")
        val modeTag = if (cfg.fullMode) "全量" else "省电"
        statusLabel.text = if (cfg.lanEnabled) {
            "$modeTag · ${AppConfig.getLanIpv4() ?: "局域网"}:${cfg.port}"
        } else {
            "$modeTag · 127.0.0.1:${cfg.port}"
        }
        loadingOverlay.visibility = View.GONE
        webView.loadUrl(targetUrl)
        maybePromptBatteryOptimization()
    }

    private fun showPortOccupiedError(port: Int) {
        statusDot.background = circleDrawable("#F85149")
        statusLabel.text = "端口被占用"
        loadingTitle.text = "本地端口 $port 已被其他服务占用"
        loadingDetail.text = "检测到 127.0.0.1:$port 上存在非 SteveDeck 服务（安全校验未通过），已阻止向其传递本机凭据。\n\n请关闭占用端口的应用或切换远程引擎。"
        rebuildLoadingActions(isRemote = false)
        loadingActionRow.visibility = View.VISIBLE
        loadingOverlay.visibility = View.VISIBLE
    }

    /** 本机挂机模式：先以挑战签名核验本地引擎身份，防止端口抢占泄密（P0-05）；确认未运行时再拉起 :engine 服务。 */
    private fun startAndConnectEngine() {
        val gen = bootGeneration.incrementAndGet()
        val startAt = System.currentTimeMillis()
        val forceStart = forceEngineStart
        forceEngineStart = false
        uiLoaded = false
        pageReady = false
        allowedWebOrigin = null
        allowedLocalOrigin = null
        allowedLocalhostOrigin = null
        val cfg = AppConfig.load(this)
        refreshTopBarByConfig(cfg)

        statusDot.background = circleDrawable("#E3B341")
        statusLabel.text = "连接引擎…"
        loadingTitle.text = "正在连接挂机引擎…"
        loadingDetail.text = "检测本地引擎状态…"
        rebuildLoadingActions(isRemote = false)
        loadingActionRow.visibility = View.GONE
        loadingOverlay.visibility = View.VISIBLE

        Thread({
            val targetUrl = AppConfig.buildViewerUrl("http://127.0.0.1:${cfg.port}", cfg.token, localEmbedded = true)

            if (!forceStart) {
                when (probeLocalEngine(cfg.port)) {
                    LocalProbeResult.VERIFIED -> {
                        mainHandler.post {
                            if (bootGeneration.get() != gen) return@post
                            applyLocalConnectedUi(cfg, targetUrl)
                        }
                        return@Thread
                    }
                    LocalProbeResult.PORT_OCCUPIED_UNKNOWN -> {
                        AppConfig.appendLog(this, "MainActivity", "本地端口 ${cfg.port} 身份挑战校验未通过（疑似端口被未知服务占用）")
                        mainHandler.post {
                            if (bootGeneration.get() != gen) return@post
                            showPortOccupiedError(cfg.port)
                        }
                        return@Thread
                    }
                    LocalProbeResult.UNREACHABLE -> {
                        /* 继续启动内置引擎 */
                    }
                }
            }

            if (forceStart) {
                // 主动重启时等待旧 :engine 进程释放端口（最长 3 秒），防止 EADDRINUSE 抢占失败
                val waitStopEnd = System.currentTimeMillis() + 3000L
                while (bootGeneration.get() == gen &&
                    System.currentTimeMillis() < waitStopEnd &&
                    probeLocalEngine(cfg.port, timeoutMs = 300) != LocalProbeResult.UNREACHABLE
                ) {
                    try {
                        Thread.sleep(150)
                    } catch (_: InterruptedException) {
                        return@Thread
                    }
                }
                if (bootGeneration.get() != gen) return@Thread
            }

            // 覆盖上次可能残留的 error 状态，避免新 :engine 进程尚未写入状态前轮询误判为本次启动失败
            AppConfig.writeState(this, "starting", "正在启动本地挂机引擎…")
            mainHandler.post {
                if (bootGeneration.get() != gen) return@post
                statusLabel.text = "引擎启动中…"
                loadingTitle.text = "正在启动 SteveDeck 挂机引擎…"
                loadingDetail.text = "首次打开会解压内置引擎，约需 2~5 秒"
                try {
                    EngineService.start(this)
                } catch (t: Throwable) {
                    val msg = "无法启动后台服务：${t.message ?: t.javaClass.simpleName}"
                    AppConfig.appendLog(this, "MainActivity", msg, t)
                    AppConfig.writeState(this, "error", msg)
                    statusDot.background = circleDrawable("#F85149")
                    statusLabel.text = "启动异常"
                    loadingTitle.text = "后台服务启动受限"
                    loadingDetail.text = "$msg\n请在系统设置中允许 SteveDeck 通知与后台运行后点「重试启动」，或改用「连远程/Docker」"
                    loadingActionRow.visibility = View.VISIBLE
                }
            }

            var deadline = System.currentTimeMillis() + 60_000L
            val hardDeadline = System.currentTimeMillis() + 180_000L
            var lastProgressAt = startAt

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

                // 慢闪存云手机首次解压可能超过 60s：只要状态仍在推进，自动续期最多到 180s
                if (state.updatedAt > lastProgressAt) {
                    lastProgressAt = state.updatedAt
                    deadline = (System.currentTimeMillis() + 45_000L).coerceAtMost(hardDeadline)
                }

                mainHandler.post {
                    if (bootGeneration.get() != gen) return@post
                    loadingDetail.text = state.message
                }

                when (probeLocalEngine(cfg.port)) {
                    LocalProbeResult.VERIFIED -> {
                        mainHandler.post {
                            if (bootGeneration.get() != gen) return@post
                            applyLocalConnectedUi(cfg, targetUrl)
                        }
                        return@Thread
                    }
                    LocalProbeResult.PORT_OCCUPIED_UNKNOWN -> {
                        AppConfig.appendLog(this, "MainActivity", "等待引擎启动期间检测到端口 ${cfg.port} 返回无效身份应答")
                        mainHandler.post {
                            if (bootGeneration.get() != gen) return@post
                            showPortOccupiedError(cfg.port)
                        }
                        return@Thread
                    }
                    LocalProbeResult.UNREACHABLE -> {
                        /* 继续等待 */
                    }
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

    private fun probeLocalEngine(port: Int, timeoutMs: Int = 600): LocalProbeResult {
        val url = URL("http://127.0.0.1:$port/health")
        val challenge = AppConfig.randomChallenge()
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
            if (code != 200) return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            val json = try { JSONObject(body) } catch (_: Throwable) { null }
                ?: return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            if (json.optString("status", "") != "ok") return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            if (json.optInt("protocolVersion", 0) < 1) return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            if (json.optJSONObject("bots") == null) return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            val nonce = AppConfig.readLocalNonce(this) ?: return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            val proof = json.optString("instanceProof", "").trim().lowercase(Locale.US)
            val expectedProof = AppConfig.hmacSha256Hex(nonce, challenge)
            if (proof.length != expectedProof.length ||
                !MessageDigest.isEqual(proof.toByteArray(Charsets.UTF_8), expectedProof.toByteArray(Charsets.UTF_8))
            ) {
                return LocalProbeResult.PORT_OCCUPIED_UNKNOWN
            }
            LocalProbeResult.VERIFIED
        } catch (_: Throwable) {
            LocalProbeResult.UNREACHABLE
        }
    }

    private fun probeRemoteHealth(url: URL, timeoutMs: Int = 2500): Boolean {
        return try {
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                requestMethod = "GET"
            }
            val code = conn.responseCode
            val body = if (code == 200) {
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } else {
                ""
            }
            conn.disconnect()
            if (code != 200) return false
            val json = try { JSONObject(body) } catch (_: Throwable) { null } ?: return false
            json.optString("status", "") == "ok" && json.optJSONObject("bots") != null
        } catch (_: Throwable) {
            false
        }
    }

    private fun isBatteryOptimizationIgnored(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        return try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(packageName) == true
        } catch (_: Throwable) {
            true
        }
    }

    @SuppressLint("BatteryLife")
    private fun requestIgnoreBatteryOptimization() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
            return
        } catch (_: Throwable) {
        }
        try {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            return
        } catch (_: Throwable) {
        }
        openAppSettings()
    }

    private fun openAppSettings() {
        try {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
        } catch (_: Throwable) {
            Toast.makeText(this, "请手动前往系统设置开启 SteveDeck 后台无限制运行", Toast.LENGTH_LONG).show()
        }
    }

    private fun areNotificationsEnabled(): Boolean {
        return try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return true
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) nm.areNotificationsEnabled() else true
        } catch (_: Throwable) {
            true
        }
    }

    private fun openNotificationSettings() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                }
                startActivity(intent)
                return
            }
        } catch (_: Throwable) {
        }
        openAppSettings()
    }

    private fun openOemAutoStartSettings() {
        val candidates = arrayOf(
            // 小米 / 红米 / HyperOS
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"),
            // 华为 / 鸿蒙
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"),
            // 荣耀
            ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            // OPPO / 一加 / 真我 ColorOS
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            // vivo / iQOO OriginOS
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            // 三星 / 魅族
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity"),
            ComponentName("com.meizu.safe", "com.meizu.safe.permission.SmartBGActivity"),
        )
        for (cn in candidates) {
            try {
                val intent = Intent().apply {
                    component = cn
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (packageManager.resolveActivity(intent, 0) != null) {
                    startActivity(intent)
                    return
                }
            } catch (_: Throwable) {
            }
        }
        openAppSettings()
    }

    private fun maybePromptBatteryOptimization() {
        if (isFinishing || isDestroyed || batteryDialogShownThisSession) return
        val cfg = AppConfig.load(this)
        if (cfg.mode != AppConfig.MODE_LOCAL || cfg.batteryPromptDismissed) return
        if (isBatteryOptimizationIgnored()) return

        batteryDialogShownThisSession = true
        AppConfig.save(this, cfg.copy(batteryPromptDismissed = true))

        AlertDialog.Builder(this)
            .setTitle("开启后台挂机保活")
            .setMessage(
                "为确保锁屏或切到后台时挂机引擎不被系统冻结或查杀，建议将 SteveDeck 设为「不受电池优化限制」（允许后台运行）。\n\n" +
                    "小米/OPPO/vivo/华为/鸿蒙等机型还建议在系统设置中开启「允许自启动」并在多任务页面锁定本应用。"
            )
            .setPositiveButton("立即放行（推荐）") { _, _ -> requestIgnoreBatteryOptimization() }
            .setNegativeButton("稍后再说", null)
            .show()
    }

    private fun showKeepAliveDialog() {
        val cfg = AppConfig.load(this)
        val ignored = isBatteryOptimizationIgnored()
        val notifOk = areNotificationsEnabled()
        val state = AppConfig.readState(this)
        val engineRunning = state.phase == "running"
        val msg = buildString {
            appendLine("独立进程前台服务（:engine）：" + if (engineRunning) state.message.ifBlank { "运行中 ✓" } else state.message)
            appendLine("后台高优先级 Wi-Fi 锁 + CPU WakeLock：已启用 ✓")
            appendLine("5 分钟 Doze 唤醒巡检 + 僵尸断线自愈：已启用 ✓")
            appendLine("开机 / 更新后自动续挂：" + if (cfg.autoStartOnBoot) "已开启 ✓" else "未开启（可在下方或「模式」开启）")
            appendLine("常驻通知权限：" + if (notifOk) "已开启 ✓" else "未开启（关闭后极易被系统杀后台）⚠️")
            appendLine("系统电池优化白名单：" + if (ignored) "已放行（无限制）✓" else "受限（建议立即放行）⚠️")
            appendLine()
            append("防杀四步必检（小米/OPPO/vivo/华为/鸿蒙）：① 电池选「无限制」 ② 允许「自启动与后台运行」 ③ 多任务卡片上锁 ④ 开启常驻通知与 WLAN 休眠不断网。")
        }
        val builder = AlertDialog.Builder(this)
            .setTitle("后台 7×24 保活状态")
            .setMessage(msg)
            .setPositiveButton("关闭", null)
            .setNeutralButton("自启动与权限设置") { _, _ -> openOemAutoStartSettings() }
        if (!notifOk) {
            builder.setNegativeButton("开启通知权限") { _, _ -> openNotificationSettings() }
        } else if (!ignored) {
            builder.setNegativeButton("立即放行电池优化") { _, _ -> requestIgnoreBatteryOptimization() }
        } else {
            builder.setNegativeButton(if (cfg.autoStartOnBoot) "关闭开机自启" else "开启开机自启") { _, _ ->
                val next = !cfg.autoStartOnBoot
                AppConfig.save(this, cfg.copy(autoStartOnBoot = next))
                Toast.makeText(this, if (next) "已开启设备开机/更新后自动续挂" else "已关闭开机自启", Toast.LENGTH_SHORT).show()
            }
        }
        builder.show()
    }

    private fun showModeDialog() {
        val cfg = AppConfig.load(this)
        val batteryLabel = if (isBatteryOptimizationIgnored()) "已放行 ✓" else "受限 ⚠️"
        val bootLabel = if (cfg.autoStartOnBoot) "已开启 ✓" else "未开启"
        val items = arrayOf(
            (if (cfg.fullMode) "✓ " else "   ") + "本机全量模式（可开 3D 视角 · 512MB 堆 · 完整贴图）",
            (if (!cfg.fullMode) "✓ " else "   ") + "本机省电模式（低内存纯挂机 · 384MB 堆）",
            "   远程查看器（连接 Docker / 电脑 / 扫码）",
            "   后台保活设置（电池优化：$batteryLabel）",
            "   开机自启挂机（当前：$bootLabel）",
        )
        AlertDialog.Builder(this)
            .setTitle("选择运行模式")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> {
                        if (!cfg.fullMode || cfg.mode != AppConfig.MODE_LOCAL) {
                            AppConfig.save(this, cfg.copy(mode = AppConfig.MODE_LOCAL, fullMode = true, maxHeapMb = 512))
                            restartEngineNow()
                        }
                    }
                    1 -> {
                        if (cfg.fullMode || cfg.mode != AppConfig.MODE_LOCAL) {
                            AppConfig.save(this, cfg.copy(mode = AppConfig.MODE_LOCAL, fullMode = false, maxHeapMb = 384))
                            restartEngineNow()
                        }
                    }
                    2 -> showRemoteDialog()
                    3 -> showKeepAliveDialog()
                    4 -> {
                        val next = !cfg.autoStartOnBoot
                        AppConfig.save(this, cfg.copy(autoStartOnBoot = next))
                        Toast.makeText(
                            this,
                            if (next) "已开启开机自启挂机（需系统允许自启动权限）" else "已关闭开机自启挂机",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showRemoteDialog() {
        val cfg = AppConfig.load(this)
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(4))
        }

        val desc = TextView(this).apply {
            text = "可将手机当成纯查看/遥控器，连接 Docker、服务器或另一台设备上的 SteveDeck 引擎（本机引擎会自动停用省电）。"
            textSize = 12f
            setTextColor(Color.parseColor("#8B949E"))
            setPadding(0, 0, 0, dp(10))
        }
        val initialOrigin = AppConfig.normalizeOrigin(cfg.remoteUrl)
        var lastDialogOrigin = initialOrigin
        var autoFilledOrigin: String? = initialOrigin
        var suppressTokenWatch = false

        val urlInput = EditText(this).apply {
            hint = "地址或连接串（如 192.168.1.10:8723 或 mcbot://...）"
            setText(cfg.remoteUrl)
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        val tokenInput = EditText(this).apply {
            hint = "访问令牌（粘贴连接串或扫码时可留空）"
            setText(initialOrigin?.let { AppConfig.tokenForOrigin(cfg, it) } ?: cfg.remoteToken)
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        }
        tokenInput.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                if (!suppressTokenWatch) {
                    // 用户主动手动输入新令牌，绑定到最终提交的目标地址
                    autoFilledOrigin = null
                }
            }
        })
        urlInput.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                val nextOrigin = AppConfig.normalizeOrigin(s?.toString().orEmpty())
                if (nextOrigin != lastDialogOrigin) {
                    lastDialogOrigin = nextOrigin
                    // P0-04：切换目标地址时清空旧服务器预填令牌（仅回填目标 Origin 自己保存过的令牌）
                    val originToken = nextOrigin?.let { AppConfig.tokenForOrigin(cfg, it) }.orEmpty()
                    suppressTokenWatch = true
                    tokenInput.setText(originToken)
                    suppressTokenWatch = false
                    autoFilledOrigin = nextOrigin
                }
            }
        })
        container.addView(desc)
        container.addView(urlInput)
        container.addView(tokenInput)

        AlertDialog.Builder(this)
            .setTitle("连接远程引擎 / Docker")
            .setView(container)
            .setPositiveButton("连接远程") { _, _ ->
                val parsed = AppConfig.parseRemoteInput(
                    urlInput.text.toString(),
                    tokenInput.text.toString(),
                    fallbackOrigin = autoFilledOrigin,
                )
                if (parsed == null) {
                    Toast.makeText(this, "请输入有效的引擎地址或 mcbot:// 连接串", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }
                saveAndConnectRemote(parsed)
            }
            .setNeutralButton("扫码连接") { _, _ ->
                launchQrScanner()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun saveAndConnectRemote(target: ParsedRemoteTarget) {
        val cfg = AppConfig.load(this)
        connectRemoteViewer(cfg, targetOverride = target)
    }

    private fun switchToLocalMode() {
        val cfg = AppConfig.load(this)
        val updated = cfg.copy(mode = AppConfig.MODE_LOCAL)
        AppConfig.save(this, updated)
        if (this::webView.isInitialized) {
            webView.stopLoading()
            webView.loadUrl("about:blank")
        }
        refreshTopBarByConfig(updated)
        startAndConnectEngine()
    }

    private fun launchQrScanner() {
        @Suppress("DEPRECATION")
        startActivityForResult(Intent(this, QrScanActivity::class.java), REQ_QR_SCAN)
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
        forceEngineStart = true
        EngineService.stop(this)
        if (this::webView.isInitialized) {
            webView.stopLoading()
            webView.loadUrl("about:blank")
        }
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
