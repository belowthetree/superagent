package com.superagent.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed Android Keystore AES-256-GCM vault storing per-host Ed25519
 * device keypairs completely isolated from WebView `localStorage`.
 */
@CapacitorPlugin(name = "SuperagentKeystore")
class SuperagentKeystorePlugin : Plugin() {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "superagent_remote_vault_v1"
        private const val PREFS_NAME = "superagent_keystore_vault"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private val vaultLock = Any()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        synchronized(vaultLock) {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            val existing = ks.getKey(KEY_ALIAS, null)
            if (existing is SecretKey) return existing

            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
            val spec = KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
            generator.init(spec)
            return generator.generateKey()
        }
    }

    private fun prefs() = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @PluginMethod
    fun setItem(call: PluginCall) {
        val key = call.getString("key")
        val value = call.getString("value")
        if (key.isNullOrBlank() || value == null) {
            call.reject("Missing key or value")
            return
        }
        try {
            synchronized(vaultLock) {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey())
                val iv = cipher.iv
                val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
                val combined = ByteArray(iv.size + ciphertext.size)
                System.arraycopy(iv, 0, combined, 0, iv.size)
                System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
                val encoded = Base64.encodeToString(combined, Base64.NO_WRAP)
                prefs().edit().putString(key, encoded).apply()
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Keystore encrypt failed: ${e.message}", e)
        }
    }

    @PluginMethod
    fun getItem(call: PluginCall) {
        val key = call.getString("key")
        if (key.isNullOrBlank()) {
            call.reject("Missing key")
            return
        }
        try {
            val plaintext = synchronized(vaultLock) {
                val encoded = prefs().getString(key, null) ?: return@synchronized null
                val combined = Base64.decode(encoded, Base64.NO_WRAP)
                if (combined.size <= 12) {
                    throw IllegalStateException("Corrupted keystore entry: payload too short")
                }
                val iv = combined.copyOfRange(0, 12)
                val ciphertext = combined.copyOfRange(12, combined.size)
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, getOrCreateSecretKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
                String(cipher.doFinal(ciphertext), Charsets.UTF_8)
            }
            if (plaintext == null) {
                call.resolve(JSObject().put("value", JSObject.NULL))
            } else {
                call.resolve(JSObject().put("value", plaintext))
            }
        } catch (e: Exception) {
            call.reject("Keystore decrypt failed: ${e.message}", e)
        }
    }

    @PluginMethod
    fun removeItem(call: PluginCall) {
        val key = call.getString("key")
        if (!key.isNullOrBlank()) {
            synchronized(vaultLock) {
                prefs().edit().remove(key).apply()
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun keys(call: PluginCall) {
        val arr = JSArray()
        synchronized(vaultLock) {
            for (k in prefs().all.keys) {
                arr.put(k)
            }
        }
        call.resolve(JSObject().put("keys", arr))
    }
}
