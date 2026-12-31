package com.superagent.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * Custom Android bridge providing:
 * 1) Optional Android 14+ `dataSync` foreground keepalive service.
 * 2) High-priority local notification channel for approvals, questions, and persistent router alerts
 *    with Deep Link navigation (`superagent://session?hostId=...&sessionId=...`). Zero Google FCM.
 * 3) Battery optimization whitelist guidance.
 * 4) `WIFI` <-> `CELLULAR` network transition broadcasts triggering direct-path make-before-break probes.
 */
@CapacitorPlugin(
    name = "SuperagentForegroundBridge",
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications"),
        Permission(strings = [Manifest.permission.CAMERA], alias = "camera")
    ]
)
class SuperagentForegroundBridgePlugin : Plugin() {
    companion object {
        private const val ALERT_CHANNEL_ID = "superagent_alerts"

        @Volatile
        private var pendingDeepLink: String? = null

        @Volatile
        private var activeInstance: SuperagentForegroundBridgePlugin? = null

        fun captureDeepLink(intent: Intent?) {
            val data = intent?.dataString ?: return
            if (data.startsWith("superagent://")) {
                pendingDeepLink = data
                activeInstance?.emitDeepLink(data)
            }
        }
    }

    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    @Volatile
    private var lastNetworkType: String? = null

    @Volatile
    private var lastNetworkConnected: Boolean? = null

    override fun load() {
        super.load()
        activeInstance = this
        ensureAlertChannel()
        registerNetworkCallback()
    }

    override fun handleOnDestroy() {
        if (activeInstance === this) activeInstance = null
        unregisterNetworkCallback()
        super.handleOnDestroy()
    }

    private fun ensureAlertChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = context.getSystemService(NotificationManager::class.java) ?: return
            val channel = NotificationChannel(
                ALERT_CHANNEL_ID,
                "审批与常驻告警",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "工具审批、提问及常驻路由告警的高优本地提醒"
                enableVibration(true)
            }
            mgr.createNotificationChannel(channel)
        }
    }

    private fun emitDeepLink(url: String) {
        val obj = JSObject().put("url", url)
        try {
            val uri = Uri.parse(url)
            uri.getQueryParameter("hostId")?.let { obj.put("hostId", it) }
            uri.getQueryParameter("sessionId")?.let { obj.put("sessionId", it) }
        } catch (_: Exception) {
            // ignore malformed query
        }
        notifyListeners("deepLink", obj, true)
    }

    private fun emitNetworkState(type: String, connected: Boolean) {
        if (lastNetworkType == type && lastNetworkConnected == connected) return
        lastNetworkType = type
        lastNetworkConnected = connected
        val obj = JSObject()
            .put("type", type)
            .put("connected", connected)
        notifyListeners("networkChanged", obj)
    }

    private fun resolveNetworkType(caps: NetworkCapabilities?): String {
        if (caps == null) return "none"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "unknown"
        }
    }

    private fun registerNetworkCallback() {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                emitNetworkState(resolveNetworkType(caps), true)
            }

            override fun onLost(network: Network) {
                val activeCaps = cm.getNetworkCapabilities(cm.activeNetwork)
                emitNetworkState(resolveNetworkType(activeCaps), activeCaps != null)
            }
        }
        try {
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(request, callback)
            networkCallback = callback
        } catch (_: Exception) {
            networkCallback = null
        }
    }

    private fun unregisterNetworkCallback() {
        val cb = networkCallback ?: return
        networkCallback = null
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        try {
            cm.unregisterNetworkCallback(cb)
        } catch (_: Exception) {
            // ignore
        }
    }

    @PluginMethod
    fun getPendingDeepLink(call: PluginCall) {
        val url = pendingDeepLink
        pendingDeepLink = null
        call.resolve(JSObject().put("url", url ?: JSObject.NULL))
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        requestPermissionForAlias("notifications", call, "notificationsPermissionCallback")
    }

    @PermissionCallback
    private fun notificationsPermissionCallback(call: PluginCall) {
        val granted = getPermissionState("notifications") == PermissionState.GRANTED
        call.resolve(JSObject().put("granted", granted))
    }

    @PluginMethod
    fun requestCameraPermission(call: PluginCall) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            call.resolve(JSObject().put("granted", true).put("state", "granted"))
            return
        }
        requestPermissionForAlias("camera", call, "cameraPermissionCallback")
    }

    @PermissionCallback
    private fun cameraPermissionCallback(call: PluginCall) {
        val state = getPermissionState("camera")
        val granted = state == PermissionState.GRANTED
        call.resolve(JSObject().put("granted", granted).put("state", state.toString()))
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        try {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", context.packageName, null)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("opened", true))
        } catch (_: Exception) {
            call.resolve(JSObject().put("opened", false))
        }
    }

    @PluginMethod
    fun setSystemBarsStyle(call: PluginCall) {
        val isDark = call.getBoolean("isDark") ?: false
        val backgroundColor = call.getString("backgroundColor") ?: ""
        val act = activity as? MainActivity
        if (act == null) {
            call.resolve(JSObject().put("applied", false))
            return
        }
        act.runOnUiThread {
            act.applySystemBarsStyle(isDark, backgroundColor)
            call.resolve(JSObject().put("applied", true))
        }
    }

    @PluginMethod
    fun getWindowInsets(call: PluginCall) {
        val act = activity as? MainActivity
        if (act == null) {
            call.resolve(
                JSObject()
                    .put("imeOpen", false)
                    .put("imeHeightDp", 0)
                    .put("cornerTopDp", 0.0)
                    .put("cornerBottomDp", 0.0)
                    .put("cornerHorizontalDp", 0.0)
            )
            return
        }
        call.resolve(act.getLatestWindowInsets())
    }

    @PluginMethod
    fun startForegroundService(call: PluginCall) {
        val title = call.getString("title") ?: "superagent 已连接"
        val text = call.getString("text") ?: "E2EE 远程通道保持中"
        val intent = Intent(context, SuperagentKeepAliveService::class.java).apply {
            action = SuperagentKeepAliveService.ACTION_START
            putExtra(SuperagentKeepAliveService.EXTRA_TITLE, title)
            putExtra(SuperagentKeepAliveService.EXTRA_TEXT, text)
        }
        try {
            ContextCompat.startForegroundService(context, intent)
            call.resolve(JSObject().put("started", true))
        } catch (e: IllegalStateException) {
            SuperagentKeepAliveService.isRunning = false
            call.resolve(JSObject().put("started", false).put("error", e.message ?: "Foreground service start disallowed"))
        } catch (e: SecurityException) {
            SuperagentKeepAliveService.isRunning = false
            call.resolve(JSObject().put("started", false).put("error", e.message ?: "Foreground service permission denied"))
        }
    }

    @PluginMethod
    fun updateForegroundStatus(call: PluginCall) {
        if (!SuperagentKeepAliveService.isRunning) {
            call.resolve(JSObject().put("updated", false))
            return
        }
        val title = call.getString("title") ?: "superagent 已连接"
        val text = call.getString("text") ?: "E2EE 远程通道保持中"
        val intent = Intent(context, SuperagentKeepAliveService::class.java).apply {
            action = SuperagentKeepAliveService.ACTION_UPDATE
            putExtra(SuperagentKeepAliveService.EXTRA_TITLE, title)
            putExtra(SuperagentKeepAliveService.EXTRA_TEXT, text)
        }
        try {
            context.startService(intent)
            call.resolve(JSObject().put("updated", true))
        } catch (e: IllegalStateException) {
            call.resolve(JSObject().put("updated", false).put("error", e.message ?: "Background service update disallowed"))
        } catch (e: SecurityException) {
            call.resolve(JSObject().put("updated", false).put("error", e.message ?: "Service update denied"))
        }
    }

    @PluginMethod
    fun stopForegroundService(call: PluginCall) {
        val intent = Intent(context, SuperagentKeepAliveService::class.java)
        try {
            context.stopService(intent)
        } catch (_: Exception) {
            // ignore stop errors when already stopped
        }
        SuperagentKeepAliveService.isRunning = false
        call.resolve(JSObject().put("stopped", true))
    }

    @PluginMethod
    fun notifyHighPriority(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            call.resolve(JSObject().put("notified", false))
            return
        }
        ensureAlertChannel()
        val id = call.getInt("id") ?: 2001
        val title = call.getString("title") ?: "superagent"
        val body = call.getString("body") ?: ""
        val deepLink = call.getString("deepLink")

        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!deepLink.isNullOrBlank()) {
                action = Intent.ACTION_VIEW
                data = Uri.parse(deepLink)
            }
        }
        val pi = PendingIntent.getActivity(
            context,
            id,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notif = NotificationCompat.Builder(context, ALERT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_superagent)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE or NotificationCompat.DEFAULT_SOUND)
            .build()

        val mgr = context.getSystemService(NotificationManager::class.java)
        mgr?.notify(id, notif)
        call.resolve(JSObject().put("notified", true))
    }

    @PluginMethod
    fun isIgnoringBatteryOptimizations(call: PluginCall) {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val ignoring = pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
        call.resolve(JSObject().put("ignoring", ignoring))
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    fun requestIgnoreBatteryOptimizations(call: PluginCall) {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isIgnoringBatteryOptimizations(context.packageName) == true) {
            call.resolve(JSObject().put("requested", true))
            return
        }
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${context.packageName}")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("requested", true))
        } catch (_: Exception) {
            call.resolve(JSObject().put("requested", false))
        }
    }
}
