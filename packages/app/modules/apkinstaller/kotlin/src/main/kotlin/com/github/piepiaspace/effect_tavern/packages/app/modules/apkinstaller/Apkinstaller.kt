package com.github.piepiaspace.effect_tavern.packages.app.modules.apkinstaller

import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import dev.mygo.Native
import java.io.File
import java.security.MessageDigest

fun makeInstaller(): Installer = AndroidApkInstaller()

private class AndroidApkInstaller : Installer {
    override fun canInstall(): Boolean {
        return Native.context.packageManager.canRequestPackageInstalls()
    }

    override fun openInstallSettings() {
        val ctx = Native.context
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${ctx.packageName}"),
        ).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        Native.onMain {
            (Native.activity ?: ctx).startActivity(intent)
        }
    }

    override fun versionCode(): Long {
        val ctx = Native.context
        val info = getInstalledPackageInfo(ctx.packageManager, ctx.packageName, 0)
        return PackageInfoCompat.getLongVersionCode(info)
    }

    override fun installAPK(path: String) {
        val ctx = Native.context
        val pm = ctx.packageManager
        if (!pm.canRequestPackageInstalls()) {
            throw ApkinstallerException(ApkinstallerError.PERMISSION_DENIED)
        }

        val file = File(path)
        if (!file.isFile || !file.canRead()) {
            throw ApkinstallerException(ApkinstallerError.INVALID_APK, "APK file is missing or unreadable")
        }

        val sigFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }

        val apkInfo = getArchivePackageInfo(pm, file.absolutePath, sigFlag)
            ?: throw ApkinstallerException(ApkinstallerError.INVALID_APK, "Could not parse APK archive")

        if (apkInfo.packageName != ctx.packageName) {
            throw ApkinstallerException(
                ApkinstallerError.PACKAGE_MISMATCH,
                "Expected ${ctx.packageName}, got ${apkInfo.packageName}",
            )
        }

        val installedInfo = getInstalledPackageInfo(pm, ctx.packageName, sigFlag)
        val installedCode = PackageInfoCompat.getLongVersionCode(installedInfo)
        val apkCode = PackageInfoCompat.getLongVersionCode(apkInfo)
        if (apkCode <= installedCode) {
            throw ApkinstallerException(
                ApkinstallerError.VERSION_NOT_NEWER,
                "APK versionCode $apkCode is not newer than installed $installedCode",
            )
        }

        val installedSigs = installedCertificateDigests(pm, ctx.packageName, installedInfo)
        val apkSigs = archiveCertificateDigests(pm, file.absolutePath, apkInfo)
        if (installedSigs.isEmpty() || installedSigs != apkSigs) {
            throw ApkinstallerException(ApkinstallerError.SIGNATURE_MISMATCH)
        }

        val authority = "${ctx.packageName}.mygo.files"
        val uri = FileProvider.getUriForFile(ctx, authority, file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        Native.onMain {
            (Native.activity ?: ctx).startActivity(intent)
        }
    }

    private fun getInstalledPackageInfo(pm: PackageManager, pkg: String, flags: Int): PackageInfo {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkg, flags)
        }
    }

    private fun getArchivePackageInfo(pm: PackageManager, path: String, flags: Int): PackageInfo? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(path, flags)
        }
    }

    private fun installedCertificateDigests(pm: PackageManager, pkg: String, info: PackageInfo): Set<String> {
        val digests = certificateDigests(info)
        if (digests.isNotEmpty() || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return digests
        @Suppress("DEPRECATION")
        val legacy = getInstalledPackageInfo(pm, pkg, PackageManager.GET_SIGNATURES)
        return legacyCertificateDigests(legacy)
    }

    // Android 9/10 and some OEM ROMs return signingInfo == null for uninstalled archive APKs
    // when queried only with GET_SIGNING_CERTIFICATES; fall back to legacy GET_SIGNATURES (V1).
    private fun archiveCertificateDigests(pm: PackageManager, path: String, info: PackageInfo): Set<String> {
        val digests = certificateDigests(info)
        if (digests.isNotEmpty() || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return digests
        @Suppress("DEPRECATION")
        val legacy = getArchivePackageInfo(pm, path, PackageManager.GET_SIGNATURES) ?: return emptySet()
        return legacyCertificateDigests(legacy)
    }

    private fun certificateDigests(info: PackageInfo): Set<String> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return emptySet()
            val signatures: Array<Signature> = (
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners
                } else {
                    signingInfo.signingCertificateHistory
                }
            ) ?: return emptySet()
            return hashSignatures(signatures)
        }
        return legacyCertificateDigests(info)
    }

    private fun legacyCertificateDigests(info: PackageInfo): Set<String> {
        @Suppress("DEPRECATION")
        val signatures = info.signatures ?: return emptySet()
        return hashSignatures(signatures)
    }

    private fun hashSignatures(signatures: Array<Signature>): Set<String> {
        if (signatures.isEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        return signatures.map { sig ->
            digest.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }
}
