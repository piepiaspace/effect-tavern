// Package apkinstaller verifies and launches Android APK updates through the system installer.
package apkinstaller

import "github.com/egoist/mygo/native"

var (
	ErrPermissionDenied  = native.NewError("permission_denied")
	ErrInvalidAPK        = native.NewError("invalid_apk")
	ErrPackageMismatch   = native.NewError("package_mismatch")
	ErrVersionNotNewer   = native.NewError("version_not_newer")
	ErrSignatureMismatch = native.NewError("signature_mismatch")
)

//mygo:native
type Installer interface {
	CanInstall() (bool, error)
	OpenInstallSettings() error
	VersionCode() (int64, error)
	InstallAPK(path string) error
}
