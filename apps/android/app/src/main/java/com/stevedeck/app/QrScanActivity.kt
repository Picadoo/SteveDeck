package com.stevedeck.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.hardware.Camera
import android.os.Bundle
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.EnumMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@Suppress("DEPRECATION")
class QrScanActivity : Activity(), SurfaceHolder.Callback {

    companion object {
        const val EXTRA_QR_TEXT = "qr_text"
        private const val REQ_CAMERA = 3001
    }

    private lateinit var surfaceView: SurfaceView
    private lateinit var torchBtn: TextView

    private var camera: Camera? = null
    private var surfaceReady = false
    private var torchOn = false
    private val finished = AtomicBoolean(false)
    private val decoding = AtomicBoolean(false)
    private val decodeExecutor = Executors.newSingleThreadExecutor()
    private val reader = MultiFormatReader().apply {
        val hints = EnumMap<DecodeHintType, Any>(DecodeHintType::class.java)
        hints[DecodeHintType.POSSIBLE_FORMATS] = listOf(BarcodeFormat.QR_CODE)
        hints[DecodeHintType.TRY_HARDER] = true
        setHints(hints)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            Toast.makeText(this, "当前设备没有可用摄像头，请改用手动粘贴连接串", Toast.LENGTH_LONG).show()
            finish()
            return
        }
        setContentView(buildView())
        surfaceView.holder.addCallback(this)

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
        }
    }

    override fun onResume() {
        super.onResume()
        if (surfaceReady && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCameraAndPreview()
        }
    }

    override fun onPause() {
        releaseCamera()
        super.onPause()
    }

    override fun onDestroy() {
        releaseCamera()
        decodeExecutor.shutdownNow()
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_CAMERA) {
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                if (surfaceReady) openCameraAndPreview()
            } else {
                Toast.makeText(this, "需要相机权限才能扫描二维码", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceReady = true
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCameraAndPreview()
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        if (camera == null && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCameraAndPreview()
        }
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceReady = false
        releaseCamera()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun buildView(): View {
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }

        surfaceView = SurfaceView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        root.addView(surfaceView)

        // 中央扫描框提示
        val scanBox = View(this).apply {
            layoutParams = FrameLayout.LayoutParams(dp(240), dp(240), Gravity.CENTER)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(12).toFloat()
                setStroke(dp(3), Color.parseColor("#3FB950"))
                setColor(Color.TRANSPARENT)
            }
        }
        root.addView(scanBox)

        val topHint = TextView(this).apply {
            text = "对准 Docker / 电脑端「设置 → 连接手机」的二维码"
            textSize = 14f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#88000000"))
            setPadding(dp(16), dp(14), dp(16), dp(14))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            )
        }
        root.addView(topHint)

        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#99000000"))
            setPadding(dp(16), dp(14), dp(16), dp(20))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            )
        }

        torchBtn = makeActionBtn("手电筒") { toggleTorch() }
        val cancelBtn = makeActionBtn("取消") { finish() }
        bottomBar.addView(torchBtn)
        bottomBar.addView(cancelBtn)
        root.addView(bottomBar)

        return root
    }

    private fun makeActionBtn(label: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = label
            textSize = 14f
            setTextColor(Color.WHITE)
            setPadding(dp(22), dp(10), dp(22), dp(10))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#30363D"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(10)
                marginEnd = dp(10)
            }
            setOnClickListener { onClick() }
        }
    }

    private fun findCameraId(): Int {
        val count = Camera.getNumberOfCameras()
        val info = Camera.CameraInfo()
        for (i in 0 until count) {
            Camera.getCameraInfo(i, info)
            if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) return i
        }
        return if (count > 0) 0 else -1
    }

    private fun resolveDisplayOrientation(cameraId: Int): Int {
        val info = Camera.CameraInfo()
        Camera.getCameraInfo(cameraId, info)
        @Suppress("DEPRECATION")
        val rotation = windowManager.defaultDisplay.rotation
        val degrees = when (rotation) {
            android.view.Surface.ROTATION_0 -> 0
            android.view.Surface.ROTATION_90 -> 90
            android.view.Surface.ROTATION_180 -> 180
            android.view.Surface.ROTATION_270 -> 270
            else -> 0
        }
        return if (info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT) {
            (360 - (info.orientation + degrees) % 360) % 360
        } else {
            (info.orientation - degrees + 360) % 360
        }
    }

    private fun openCameraAndPreview() {
        if (camera != null || finished.get()) return
        try {
            val camId = findCameraId()
            if (camId < 0) throw IllegalStateException("无法打开摄像头")
            val cam = Camera.open(camId) ?: throw IllegalStateException("无法打开摄像头")
            camera = cam
            cam.setDisplayOrientation(resolveDisplayOrientation(camId))

            val params = cam.parameters
            val focusModes = params.supportedFocusModes ?: emptyList()
            when {
                focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE) ->
                    params.focusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE
                focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO) ->
                    params.focusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO
                focusModes.contains(Camera.Parameters.FOCUS_MODE_AUTO) ->
                    params.focusMode = Camera.Parameters.FOCUS_MODE_AUTO
            }
            // 选择接近 1280x720 的预览分辨率，兼顾清晰度与低端机解码速度
            val sizes = params.supportedPreviewSizes
            if (!sizes.isNullOrEmpty()) {
                val best = sizes.minByOrNull { s ->
                    val pixels = s.width * s.height
                    kotlin.math.abs(pixels - 1280 * 720)
                }
                if (best != null) params.setPreviewSize(best.width, best.height)
            }
            try {
                cam.parameters = params
            } catch (_: Throwable) {
            }

            val previewSize = cam.parameters.previewSize
            val pw = previewSize.width
            val ph = previewSize.height

            cam.setPreviewDisplay(surfaceView.holder)
            cam.setPreviewCallback { data, _ ->
                if (data == null || finished.get()) return@setPreviewCallback
                if (!decoding.compareAndSet(false, true)) return@setPreviewCallback
                val copy = data.copyOf()
                try {
                    decodeExecutor.execute {
                        try {
                            decodeFrame(copy, pw, ph)
                        } finally {
                            decoding.set(false)
                        }
                    }
                } catch (_: Throwable) {
                    decoding.set(false)
                }
            }
            cam.startPreview()
        } catch (t: Throwable) {
            Toast.makeText(this, "打开摄像头失败：${t.message ?: t.javaClass.simpleName}", Toast.LENGTH_LONG).show()
            finish()
        }
    }

    private fun decodeFrame(nv21: ByteArray, width: Int, height: Int) {
        if (finished.get()) return
        try {
            // 裁剪 85% 中央区域解码（兼容近距离大图二维码，同时减少边缘背景解码开销）
            val boxW = (width * 0.85).toInt().coerceIn(200, width)
            val boxH = (height * 0.85).toInt().coerceIn(200, height)
            val left = (width - boxW) / 2
            val top = (height - boxH) / 2
            val source = PlanarYUVLuminanceSource(nv21, width, height, left, top, boxW, boxH, false)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            val result = reader.decodeWithState(bitmap)
            val text = result?.text?.trim().orEmpty()
            if (text.isNotEmpty() && finished.compareAndSet(false, true)) {
                runOnUiThread {
                    setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_TEXT, text))
                    finish()
                }
            }
        } catch (_: Throwable) {
            // 未识别到二维码属于正常帧
        } finally {
            reader.reset()
        }
    }

    private fun toggleTorch() {
        val cam = camera ?: return
        try {
            val params = cam.parameters
            val modes = params.supportedFlashModes ?: return
            torchOn = !torchOn
            params.flashMode = if (torchOn && modes.contains(Camera.Parameters.FLASH_MODE_TORCH)) {
                Camera.Parameters.FLASH_MODE_TORCH
            } else {
                torchOn = false
                Camera.Parameters.FLASH_MODE_OFF
            }
            cam.parameters = params
            torchBtn.text = if (torchOn) "关手电" else "手电筒"
        } catch (_: Throwable) {
        }
    }

    private fun releaseCamera() {
        val cam = camera ?: return
        camera = null
        torchOn = false
        try {
            cam.setPreviewCallback(null)
            cam.stopPreview()
        } catch (_: Throwable) {
        }
        try {
            cam.release()
        } catch (_: Throwable) {
        }
    }
}
