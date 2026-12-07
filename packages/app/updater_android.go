//go:build android

package main

import (
	"errors"
	"sync"

	"github.com/egoist/mygo"
	"github.com/piepiaspace/effect-tavern/packages/app/modules/apkinstaller"
)

type apkInstallerAdapter struct {
	mu   sync.Mutex
	inst apkinstaller.Installer
}

func (a *apkInstallerAdapter) get() (apkinstaller.Installer, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.inst != nil {
		return a.inst, nil
	}
	inst, err := apkinstaller.NewInstaller()
	if err != nil {
		return nil, err
	}
	a.inst = inst
	return a.inst, nil
}

func (a *apkInstallerAdapter) CanInstall() (bool, error) {
	inst, err := a.get()
	if err != nil {
		return false, err
	}
	return inst.CanInstall()
}

func (a *apkInstallerAdapter) OpenInstallSettings() error {
	inst, err := a.get()
	if err != nil {
		return err
	}
	return inst.OpenInstallSettings()
}

func (a *apkInstallerAdapter) VersionCode() (int64, error) {
	inst, err := a.get()
	if err != nil {
		return 0, err
	}
	return inst.VersionCode()
}

func (a *apkInstallerAdapter) InstallAPK(path string) error {
	inst, err := a.get()
	if err != nil {
		return err
	}
	if err := inst.InstallAPK(path); err != nil {
		switch {
		case errors.Is(err, apkinstaller.ErrPermissionDenied):
			return errInstallPermissionRequired
		case errors.Is(err, apkinstaller.ErrPackageMismatch):
			return errUpdatePackageMismatch
		case errors.Is(err, apkinstaller.ErrVersionNotNewer):
			return errUpdateVersionNotNewer
		case errors.Is(err, apkinstaller.ErrSignatureMismatch):
			return errUpdateSignatureMismatch
		case errors.Is(err, apkinstaller.ErrInvalidAPK):
			return errUpdateInvalidAPK
		default:
			return err
		}
	}
	return nil
}

func newPlatformUpdateBackend() updateBackend {
	return &androidUpdateEngine{
		manifestURL:    defaultAndroidManifestURL,
		cacheDir:       func() (string, error) { return mygo.App.Path(mygo.PathCache) },
		httpClient:     updaterHTTPClient,
		currentVersion: mygo.App.Version,
		isDev:          mygo.IsDev,
		native:         &apkInstallerAdapter{},
	}
}
