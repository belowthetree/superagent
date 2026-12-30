package com.superagent.mobile

import android.net.Uri
import java.net.URI

/**
 * Exact CIDR guard mirroring `packages/mobile-app/src/lib/network-policy.ts`.
 * Cleartext `ws://` / `http://` is restricted strictly to RFC1918 LAN, Tailscale CGNAT,
 * loopback, and emulator host alias (application payloads remain Noise NK encrypted).
 */
object SuperagentNetworkPolicy {
    private val IPV4_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")

    fun isPrivateOrLocalHost(hostname: String): Boolean {
        val raw = hostname.trim().lowercase().removePrefix("[").removeSuffix("]")
        if (raw.isEmpty()) return false
        if (raw == "localhost" || raw == "::1") return true
        if (
            raw.endsWith(".local") ||
            raw.endsWith(".lan") ||
            raw.endsWith(".home.arpa") ||
            raw.endsWith(".ts.net")
        ) {
            return true
        }
        val match = IPV4_REGEX.matchEntire(raw) ?: return false
        val a = match.groupValues[1].toIntOrNull() ?: return false
        val b = match.groupValues[2].toIntOrNull() ?: return false
        val c = match.groupValues[3].toIntOrNull() ?: return false
        val d = match.groupValues[4].toIntOrNull() ?: return false
        if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return false

        if (a == 127) return true
        if (a == 10) return true // 10.0.0.0/8 (includes 10.0.2.2)
        if (a == 172 && b in 16..31) return true // 172.16.0.0/12
        if (a == 192 && b == 168) return true // 192.168.0.0/16
        if (a == 100 && b in 64..127) return true // Tailscale CGNAT 100.64.0.0/10
        return false
    }

    fun isCleartextAllowed(uri: Uri?): Boolean {
        if (uri == null) return false
        return when (uri.scheme?.lowercase()) {
            "http", "ws" -> isPrivateOrLocalHost(uri.host ?: "")
            else -> true
        }
    }

    fun isAllowedRelayUrl(rawUrl: String): Boolean {
        return try {
            val uri = URI(rawUrl)
            uri.scheme?.lowercase() == "wss"
        } catch (_: Exception) {
            false
        }
    }

    fun isAllowedRemoteWsUrl(rawUrl: String): Boolean {
        return try {
            val uri = URI(rawUrl)
            when (uri.scheme?.lowercase()) {
                "wss" -> true
                "ws" -> {
                    val query = uri.rawQuery ?: ""
                    if (query.contains("role=client") && query.contains("routeId=")) {
                        return false
                    }
                    isPrivateOrLocalHost(uri.host ?: "")
                }
                else -> false
            }
        } catch (_: Exception) {
            false
        }
    }
}
