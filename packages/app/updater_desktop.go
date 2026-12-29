//go:build !android && !ios

package main

import (
	"context"
	"errors"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
)

type desktopUpdateBackend struct{}

func newPlatformUpdateBackend() updateBackend {
	return desktopUpdateBackend{}
}

func (desktopUpdateBackend) Platform() string { return "desktop" }

func (desktopUpdateBackend) SupportsAutoDownload() bool { return true }

func (desktopUpdateBackend) CurrentVersion() string { return mygo.App.Version() }

func (desktopUpdateBackend) Enabled() (bool, string) {
	if mygo.Updater.Enabled() {
		return true, ""
	}
	if mygo.IsDev() {
		return false, "dev"
	}
	return false, "readonly"
}

func (desktopUpdateBackend) Prepare() {
	updater.SetHTTPClient(updaterHTTPClient())
}

func (desktopUpdateBackend) Check(ctx context.Context) (*checkedUpdate, error) {
	// Refresh HTTP client in case transport settings changed; proxy is read dynamically per request.
	updater.SetHTTPClient(updaterHTTPClient())
	up, err := mygo.Updater.Check(ctx)
	if err != nil {
		if errors.Is(err, mygo.ErrUpdatesDisabled) {
			return nil, nil
		}
		return nil, err
	}
	if up == nil {
		return nil, nil
	}
	date := ""
	if !up.Date.IsZero() {
		date = up.Date.UTC().Format(time.RFC3339)
	}
	return &checkedUpdate{
		Version: up.Version,
		Notes:   up.Notes,
		Date:    date,
		Handle:  up,
	}, nil
}

func (desktopUpdateBackend) Download(ctx context.Context, handle any, progress func(downloaded, total int64)) error {
	up, ok := handle.(*mygo.Update)
	if !ok || up == nil {
		return errors.New("missing desktop update handle")
	}
	return up.Install(ctx, progress)
}

func (desktopUpdateBackend) Install(_ any) error {
	mygo.App.Relaunch()
	return nil
}

func (desktopUpdateBackend) OpenInstallPermissionSettings() error {
	return nil
}
