//go:build ios

package main

import (
	"context"

	"github.com/egoist/mygo"
)

type unsupportedUpdateBackend struct{}

func newPlatformUpdateBackend() updateBackend {
	return unsupportedUpdateBackend{}
}

func (unsupportedUpdateBackend) Platform() string           { return "none" }
func (unsupportedUpdateBackend) SupportsAutoDownload() bool { return false }
func (unsupportedUpdateBackend) CurrentVersion() string     { return mygo.App.Version() }
func (unsupportedUpdateBackend) Enabled() (bool, string)    { return false, "unsupported" }
func (unsupportedUpdateBackend) Prepare()                   {}
func (unsupportedUpdateBackend) Check(context.Context) (*checkedUpdate, error) {
	return nil, nil
}
func (unsupportedUpdateBackend) Download(context.Context, any, func(int64, int64)) error {
	return nil
}
func (unsupportedUpdateBackend) Install(any) error                    { return nil }
func (unsupportedUpdateBackend) OpenInstallPermissionSettings() error { return nil }
