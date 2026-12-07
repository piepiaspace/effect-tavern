// Platform-independent Android APK update engine (manifest, proxy-aware download, SHA-256, cache reuse).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// defaultAndroidManifestURL is overridable at build time via
// `-ldflags "-X main.defaultAndroidManifestURL=http://127.0.0.1:8765/update-android-arm64.json"`
// for local device testing over `adb reverse`.
var defaultAndroidManifestURL = "https://github.com/piepiaspace/effect-tavern/releases/download/app-updates/update-android-arm64.json"

const (
	maxAndroidManifestBytes = 1 << 20
	androidPendingAPKName   = "pending.apk"
	androidReadyAPKName     = "update.apk"
	androidMetaFileName     = "update.meta.json"
	androidRejectedFileName = "rejected.json"
)

type androidManifest struct {
	Version     string `json:"version"`
	VersionCode int64  `json:"versionCode"`
	Notes       string `json:"notes,omitempty"`
	Date        string `json:"date,omitempty"`
	URL         string `json:"url"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
}

type androidAPKMeta struct {
	Version     string `json:"version"`
	VersionCode int64  `json:"versionCode"`
	SHA256      string `json:"sha256"`
}

// androidRejected remembers an APK the installer refused for a reason that is a property of its bytes
// (signature, package, version, malformed archive). A check that finds the same versionCode and SHA-256
// again reports that refusal instead of offering a download that can only fail the same way.
type androidRejected struct {
	VersionCode int64  `json:"versionCode"`
	SHA256      string `json:"sha256"`
	Reason      string `json:"reason"`
}

var androidRejectionReasons = map[string]error{
	"signature_mismatch": errUpdateSignatureMismatch,
	"package_mismatch":   errUpdatePackageMismatch,
	"version_not_newer":  errUpdateVersionNotNewer,
	"invalid_apk":        errUpdateInvalidAPK,
}

type androidNativeBridge interface {
	CanInstall() (bool, error)
	OpenInstallSettings() error
	VersionCode() (int64, error)
	InstallAPK(path string) error
}

type androidUpdateEngine struct {
	manifestURL    string
	cacheDir       func() (string, error)
	httpClient     func() *http.Client
	currentVersion func() string
	isDev          func() bool
	native         androidNativeBridge
}

func (e *androidUpdateEngine) Platform() string { return "android" }

func (e *androidUpdateEngine) SupportsAutoDownload() bool { return false }

func (e *androidUpdateEngine) CurrentVersion() string { return e.currentVersion() }

func (e *androidUpdateEngine) Enabled() (bool, string) {
	if e.isDev() {
		return false, "dev"
	}
	if e.native == nil {
		return false, "unsupported"
	}
	return true, ""
}

func (e *androidUpdateEngine) updatesDir() (string, error) {
	base, err := e.cacheDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(base, "updates")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, nil
}

func (e *androidUpdateEngine) currentVersionCode() int64 {
	if e.native != nil {
		if code, err := e.native.VersionCode(); err == nil && code > 0 {
			return code
		}
	}
	return androidVersionCode(e.currentVersion())
}

// Prepare removes leftover partial downloads and cleans up an installed update.apk once the new version is running.
func (e *androidUpdateEngine) Prepare() {
	dir, err := e.updatesDir()
	if err != nil {
		return
	}
	_ = os.Remove(filepath.Join(dir, androidPendingAPKName))

	if r, ok := e.readRejected(dir); ok && r.VersionCode <= e.currentVersionCode() {
		_ = os.Remove(filepath.Join(dir, androidRejectedFileName))
	}

	metaPath := filepath.Join(dir, androidMetaFileName)
	apkPath := filepath.Join(dir, androidReadyAPKName)
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		// Orphaned update.apk without metadata: clean up.
		_ = os.Remove(apkPath)
		return
	}
	var meta androidAPKMeta
	if err := json.Unmarshal(raw, &meta); err != nil || meta.VersionCode <= e.currentVersionCode() {
		_ = os.Remove(apkPath)
		_ = os.Remove(metaPath)
	}
}

func (e *androidUpdateEngine) Check(ctx context.Context) (*checkedUpdate, error) {
	if err := checkUpdateURL(e.manifestURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.manifestURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "effect-tavern-updater")
	resp, err := e.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("manifest request failed with status %d", resp.StatusCode)
	}
	var m androidManifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAndroidManifestBytes)).Decode(&m); err != nil {
		return nil, fmt.Errorf("invalid android update manifest: %w", err)
	}
	m.SHA256 = strings.ToLower(strings.TrimSpace(m.SHA256))
	if m.Version == "" || m.VersionCode <= 0 || m.URL == "" || len(m.SHA256) != 64 {
		return nil, errors.New("incomplete android update manifest")
	}
	if err := checkUpdateURL(m.URL); err != nil {
		return nil, err
	}
	if m.VersionCode <= e.currentVersionCode() {
		return nil, nil
	}
	if dir, err := e.updatesDir(); err == nil {
		if r, ok := e.readRejected(dir); ok && r.VersionCode == m.VersionCode && r.SHA256 == m.SHA256 {
			return nil, fmt.Errorf("%w: version %s was refused before", androidRejectionReasons[r.Reason], m.Version)
		}
	}

	alreadyDownloaded := e.hasVerifiedCache(m)
	return &checkedUpdate{
		Version:           m.Version,
		Notes:             m.Notes,
		Date:              m.Date,
		AlreadyDownloaded: alreadyDownloaded,
		Handle:            &m,
	}, nil
}

func (e *androidUpdateEngine) hasVerifiedCache(m androidManifest) bool {
	dir, err := e.updatesDir()
	if err != nil {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(dir, androidMetaFileName))
	if err != nil {
		return false
	}
	var meta androidAPKMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	if meta.VersionCode != m.VersionCode || strings.ToLower(meta.SHA256) != m.SHA256 {
		return false
	}
	sum, err := fileSHA256(filepath.Join(dir, androidReadyAPKName))
	return err == nil && sum == m.SHA256
}

func (e *androidUpdateEngine) Download(ctx context.Context, handle any, progress func(downloaded, total int64)) error {
	m, ok := handle.(*androidManifest)
	if !ok || m == nil {
		return errors.New("missing android manifest handle")
	}
	if e.hasVerifiedCache(*m) {
		if progress != nil && m.Size > 0 {
			progress(m.Size, m.Size)
		}
		return nil
	}

	dir, err := e.updatesDir()
	if err != nil {
		return err
	}
	pendingPath := filepath.Join(dir, androidPendingAPKName)
	readyPath := filepath.Join(dir, androidReadyAPKName)
	metaPath := filepath.Join(dir, androidMetaFileName)
	_ = os.Remove(pendingPath)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.URL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "effect-tavern-updater")
	resp, err := e.httpClient().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("apk download failed with status %d", resp.StatusCode)
	}

	total := resp.ContentLength
	if total <= 0 {
		total = m.Size
	}

	f, err := os.OpenFile(pendingPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}

	hasher := sha256.New()
	buf := make([]byte, 32*1024)
	var downloaded int64
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				f.Close()
				_ = os.Remove(pendingPath)
				return werr
			}
			_, _ = hasher.Write(buf[:n])
			downloaded += int64(n)
			if progress != nil {
				progress(downloaded, total)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			_ = os.Remove(pendingPath)
			return rerr
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(pendingPath)
		return err
	}

	actual := hex.EncodeToString(hasher.Sum(nil))
	if actual != m.SHA256 {
		_ = os.Remove(pendingPath)
		return fmt.Errorf("%w: expected %s, got %s", errUpdateChecksumMismatch, m.SHA256, actual)
	}

	if err := os.Rename(pendingPath, readyPath); err != nil {
		_ = os.Remove(pendingPath)
		return err
	}
	metaBytes, _ := json.Marshal(androidAPKMeta{
		Version:     m.Version,
		VersionCode: m.VersionCode,
		SHA256:      m.SHA256,
	})
	_ = os.WriteFile(metaPath, metaBytes, 0o600)
	return nil
}

func (e *androidUpdateEngine) readRejected(dir string) (androidRejected, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, androidRejectedFileName))
	if err != nil {
		return androidRejected{}, false
	}
	var r androidRejected
	if json.Unmarshal(raw, &r) != nil || androidRejectionReasons[r.Reason] == nil {
		return androidRejected{}, false
	}
	return r, true
}

// rejectedFrom names the refused APK by the manifest it was downloaded for, else by its cache metadata.
func rejectedFrom(handle any, metaPath, reason string) (androidRejected, bool) {
	if m, ok := handle.(*androidManifest); ok && m != nil && m.SHA256 != "" {
		return androidRejected{VersionCode: m.VersionCode, SHA256: m.SHA256, Reason: reason}, true
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return androidRejected{}, false
	}
	var meta androidAPKMeta
	if json.Unmarshal(raw, &meta) != nil || meta.SHA256 == "" {
		return androidRejected{}, false
	}
	return androidRejected{VersionCode: meta.VersionCode, SHA256: strings.ToLower(meta.SHA256), Reason: reason}, true
}

func (e *androidUpdateEngine) Install(handle any) error {
	if e.native == nil {
		return errors.New("android installer unavailable")
	}
	dir, err := e.updatesDir()
	if err != nil {
		return err
	}
	apkPath := filepath.Join(dir, androidReadyAPKName)
	metaPath := filepath.Join(dir, androidMetaFileName)
	if _, err := os.Stat(apkPath); err != nil {
		_ = os.Remove(metaPath)
		return fmt.Errorf("%w: %v", errUpdateInvalidAPK, err)
	}
	if err := e.native.InstallAPK(apkPath); err != nil {
		// A refusal is a property of the APK's bytes: drop the cache and remember the refusal, so the next
		// check reports it instead of downloading the same APK again. A permission pause keeps the cache.
		for reason, sentinel := range androidRejectionReasons {
			if !errors.Is(err, sentinel) {
				continue
			}
			if r, ok := rejectedFrom(handle, metaPath, reason); ok {
				raw, _ := json.Marshal(r)
				_ = os.WriteFile(filepath.Join(dir, androidRejectedFileName), raw, 0o600)
			}
			_ = os.Remove(apkPath)
			_ = os.Remove(metaPath)
			break
		}
		return err
	}
	return nil
}

func (e *androidUpdateEngine) OpenInstallPermissionSettings() error {
	if e.native == nil {
		return nil
	}
	return e.native.OpenInstallSettings()
}

// androidVersionCode mirrors MyGo's Android versionCode formula: major*10000 + minor*100 + patch.
func androidVersionCode(version string) int64 {
	core := strings.SplitN(strings.TrimPrefix(strings.TrimSpace(version), "v"), "-", 2)[0]
	parts := strings.SplitN(core, ".", 3)
	var code int64
	muls := [3]int64{10000, 100, 1}
	for i := 0; i < len(parts) && i < 3; i++ {
		v, _ := strconv.ParseInt(parts[i], 10, 64)
		code += v * muls[i]
	}
	if code < 1 {
		return 1
	}
	return code
}

func checkUpdateURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return errors.New("invalid update URL")
	}
	if u.Scheme == "https" {
		return nil
	}
	host := u.Hostname()
	if u.Scheme == "http" && (host == "localhost" || net.ParseIP(host).IsLoopback()) {
		return nil
	}
	return errors.New("update URL must use HTTPS")
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
