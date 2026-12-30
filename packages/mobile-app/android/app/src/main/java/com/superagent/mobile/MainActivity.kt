package com.superagent.mobile

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebViewClient
import java.io.ByteArrayInputStream

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(SuperagentKeystorePlugin::class.java)
        registerPlugin(SuperagentForegroundBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        installCleartextPolicyClient()
        SuperagentForegroundBridgePlugin.captureDeepLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        SuperagentForegroundBridgePlugin.captureDeepLink(intent)
    }

    private fun installCleartextPolicyClient() {
        val currentBridge = bridge ?: return
        currentBridge.webView.webViewClient = object : BridgeWebViewClient(currentBridge) {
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
    }
}
