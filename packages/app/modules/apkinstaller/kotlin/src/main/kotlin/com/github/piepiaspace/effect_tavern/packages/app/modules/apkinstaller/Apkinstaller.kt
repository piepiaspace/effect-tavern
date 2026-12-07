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

        val installedSigs = certificateDigests(installedInfo)
        val apkSigs = certificateDigests(apkInfo)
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

    private fun certificateDigests(info: PackageInfo): Set<String> {
        val signatures: Array<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return emptySet()
            if (signingInfo.hasMultipleSigners()) {
                signingInfo.apkContentsSigners
            } else {
                signingInfo.signingCertificateHistory
            } ?: emptyArray()
        } else {
            @Suppress("DEPRECATION")
            info.signatures ?: emptyArray()
        }
        if (signatures.isEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        return signatures.map { sig ->
            digest.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }
}
