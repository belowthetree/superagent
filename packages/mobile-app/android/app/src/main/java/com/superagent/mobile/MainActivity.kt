package com.superagent.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.RoundedCorner
import android.view.View
import android.webkit.PermissionRequest
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.JSObject
import java.io.ByteArrayInputStream
import java.util.Locale
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

class MainActivity : BridgeActivity() {
    @Volatile
    private var latestImeOpen = false

    @Volatile
    private var latestImeHeightDp = 0

    @Volatile
    private var latestCornerTopDp = 0f

    @Volatile
    private var latestCornerBottomDp = 0f

    @Volatile
    private var latestCornerHorizontalDp = 0f

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(SuperagentKeystorePlugin::class.java)
        registerPlugin(SuperagentForegroundBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        configureWindowInsets()
        configureWebViewMediaAndClients()
        SuperagentForegroundBridgePlugin.captureDeepLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        SuperagentForegroundBridgePlugin.captureDeepLink(intent)
    }

    private fun configureWindowInsets() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }

        val contentView = findViewById<View>(android.R.id.content) ?: return
        ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bottomPadding = max(sysBars.bottom, ime.bottom)
            view.setPadding(sysBars.left, sysBars.top, sysBars.right, bottomPadding)

            val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
            var topRadiusDp = 0f
            var bottomRadiusDp = 0f
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val rootInsets = view.rootWindowInsets ?: insets.toWindowInsets()
                if (rootInsets != null) {
                    val tl = rootInsets.getRoundedCorner(RoundedCorner.POSITION_TOP_LEFT)?.radius ?: 0
                    val tr = rootInsets.getRoundedCorner(RoundedCorner.POSITION_TOP_RIGHT)?.radius ?: 0
                    val bl = rootInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_LEFT)?.radius ?: 0
                    val br = rootInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_RIGHT)?.radius ?: 0
                    topRadiusDp = max(tl, tr) / density
                    bottomRadiusDp = max(bl, br) / density
                }
            }

            val sysTopDp = sysBars.top / density
            val sysBottomDp = sysBars.bottom / density
            latestCornerTopDp = min(16f, max(0f, topRadiusDp - sysTopDp))
            latestCornerBottomDp = min(20f, max(0f, bottomRadiusDp - sysBottomDp))
            latestCornerHorizontalDp = min(16f, max(0f, max(topRadiusDp, bottomRadiusDp) * 0.35f))
            latestImeHeightDp = (ime.bottom / density).roundToInt()
            latestImeOpen = ime.bottom > 0

            pushInsetsToWebView()
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(contentView)
    }

    private fun pushInsetsToWebView() {
        val webView = bridge?.webView ?: return
        val topPx = String.format(Locale.US, "%.1f", latestCornerTopDp)
        val bottomPx = String.format(Locale.US, "%.1f", latestCornerBottomDp)
        val xPx = String.format(Locale.US, "%.1f", latestCornerHorizontalDp)
        val imeDp = latestImeHeightDp
        val imeOpen = latestImeOpen
        val js = """
            (function() {
              var r = document.documentElement;
              if (!r) return;
              r.style.setProperty('--sa-corner-top', '${topPx}px');
              r.style.setProperty('--sa-corner-bottom', '${bottomPx}px');
              r.style.setProperty('--sa-corner-x', '${xPx}px');
              r.style.setProperty('--sa-ime-height', '${imeDp}px');
              r.dataset.imeOpen = '${if (imeOpen) "true" else "false"}';
              window.dispatchEvent(new CustomEvent('superagent:insets', {
                detail: {
                  imeOpen: ${imeOpen},
                  imeHeightDp: ${imeDp},
                  cornerTopDp: ${topPx},
                  cornerBottomDp: ${bottomPx},
                  cornerHorizontalDp: ${xPx}
                }
              }));
            })();
        """.trimIndent()
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    fun applySystemBarsStyle(isDark: Boolean, backgroundColorHex: String) {
        if (backgroundColorHex.isNotBlank()) {
            try {
                val parsed = Color.parseColor(backgroundColorHex.trim())
                window.decorView.setBackgroundColor(parsed)
                findViewById<View>(android.R.id.content)?.setBackgroundColor(parsed)
            } catch (_: IllegalArgumentException) {
                // ignore invalid color strings
            }
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    fun getLatestWindowInsets(): JSObject {
        return JSObject()
            .put("imeOpen", latestImeOpen)
            .put("imeHeightDp", latestImeHeightDp)
            .put("cornerTopDp", latestCornerTopDp.toDouble())
            .put("cornerBottomDp", latestCornerBottomDp.toDouble())
            .put("cornerHorizontalDp", latestCornerHorizontalDp.toDouble())
    }

    private fun configureWebViewMediaAndClients() {
        val currentBridge = bridge ?: return
        currentBridge.webView.settings.mediaPlaybackRequiresUserGesture = false

        currentBridge.webView.webViewClient = object : BridgeWebViewClient(currentBridge) {
            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                pushInsetsToWebView()
            }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val uri = request.url
                if (uri.scheme?.equals("http", ignoreCase = true) == true &&
                    !SuperagentNetworkPolicy.isCleartextAllowed(uri)
                ) {
                    return WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        403,
                        "Cleartext Blocked",
                        emptyMap(),
                        ByteArrayInputStream("Cleartext HTTP blocked by SuperagentNetworkPolicy".toByteArray(Charsets.UTF_8))
                    )
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val uri = request.url
                if (uri.scheme?.equals("http", ignoreCase = true) == true &&
                    !SuperagentNetworkPolicy.isCleartextAllowed(uri)
                ) {
                    return true
                }
                return super.shouldOverrideUrlLoading(view, request)
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                val uri = try {
                    Uri.parse(url)
                } catch (_: Exception) {
                    return true
                }
                if (uri.scheme?.equals("http", ignoreCase = true) == true &&
                    !SuperagentNetworkPolicy.isCleartextAllowed(uri)
                ) {
                    return true
                }
                @Suppress("DEPRECATION")
                return super.shouldOverrideUrlLoading(view, url)
            }
        }

        currentBridge.webView.webChromeClient = object : BridgeWebChromeClient(currentBridge) {
            override fun onPermissionRequest(request: PermissionRequest) {
                val resources = request.resources ?: emptyArray()
                val wantsVideo = resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                val wantsAudio = resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                val hasCamera = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                val hasAudio = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED

                if (wantsVideo && hasCamera && (!wantsAudio || hasAudio)) {
                    runOnUiThread {
                        request.grant(resources)
                    }
                    return
                }
                super.onPermissionRequest(request)
            }
        }
    }
}
