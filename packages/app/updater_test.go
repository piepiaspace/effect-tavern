package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type fakeUpdateBackend struct {
	platform     string
	supportsAuto bool
	current      string
	enabled      bool
	disabledWhy  string

	checkFn    func(ctx context.Context) (*checkedUpdate, error)
	downloadFn func(ctx context.Context, handle any, progress func(downloaded, total int64)) error
	installFn  func(handle any) error
	openPermFn func() error
}

func (f *fakeUpdateBackend) Platform() string           { return f.platform }
func (f *fakeUpdateBackend) SupportsAutoDownload() bool { return f.supportsAuto }
func (f *fakeUpdateBackend) CurrentVersion() string     { return f.current }
func (f *fakeUpdateBackend) Enabled() (bool, string)    { return f.enabled, f.disabledWhy }
func (f *fakeUpdateBackend) Prepare()                   {}
func (f *fakeUpdateBackend) OpenInstallPermissionSettings() error {
	if f.openPermFn != nil {
		return f.openPermFn()
	}
	return nil
}
func (f *fakeUpdateBackend) Check(ctx context.Context) (*checkedUpdate, error) {
	if f.checkFn != nil {
		return f.checkFn(ctx)
	}
	return nil, nil
}
func (f *fakeUpdateBackend) Download(ctx context.Context, handle any, progress func(downloaded, total int64)) error {
	if f.downloadFn != nil {
		return f.downloadFn(ctx, handle, progress)
	}
	return nil
}
func (f *fakeUpdateBackend) Install(handle any) error {
	if f.installFn != nil {
		return f.installFn(handle)
	}
	return nil
}

func newTestUpdater(b updateBackend) (*updaterManager, *[]UpdateState, *sync.Mutex) {
	var mu sync.Mutex
	var events []UpdateState
	m := &updaterManager{
		backend: b,
		broadcastState: func(s UpdateState) {
			mu.Lock()
			events = append(events, s)
			mu.Unlock()
		},
		broadcastOpen: func() {},
		loadPrefs:     func() (bool, bool, string) { return true, false, "" },
		savePref:      func(string, any) error { return nil },
		logf:          func(string, ...any) {},
		now:           func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) },
		stopCh:        make(chan struct{}),
		wakeCh:        make(chan struct{}, 1),
	}
	m.initState()
	return m, &events, &mu
}

func waitForStatus(t *testing.T, m *updaterManager, want string) UpdateState {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s := m.State()
		if s.Status == want {
			return s
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for status %q, got %q", want, m.State().Status)
	return UpdateState{}
}

func TestUpdaterStateMachineLifecycle(t *testing.T) {
	installed := false
	b := &fakeUpdateBackend{
		platform:     "desktop",
		supportsAuto: true,
		current:      "0.15.0",
		enabled:      true,
		checkFn: func(context.Context) (*checkedUpdate, error) {
			return &checkedUpdate{
				Version: "0.15.1",
				Notes:   "- Fixed proxy support",
				Date:    "2026-12-07T00:00:00Z",
				Handle:  "rel-0.15.1",
			}, nil
		},
		downloadFn: func(_ context.Context, _ any, progress func(int64, int64)) error {
			progress(50, 100)
			progress(100, 100)
			return nil
		},
		installFn: func(handle any) error {
			if handle != "rel-0.15.1" {
				t.Fatalf("unexpected handle: %v", handle)
			}
			installed = true
			return nil
		},
	}

	m, events, mu := newTestUpdater(b)
	if m.State().Status != "idle" {
		t.Fatalf("expected idle, got %q", m.State().Status)
	}

	s, err := m.Check(true)
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if s.Status != "available" || s.Version != "0.15.1" || s.Notes != "- Fixed proxy support" {
		t.Fatalf("unexpected available state: %+v", s)
	}

	if err := m.Download(); err != nil {
		t.Fatalf("Download failed: %v", err)
	}
	done := waitForStatus(t, m, "downloaded")
	if done.Downloaded != 100 || done.Total != 100 {
		t.Fatalf("unexpected downloaded progress: %+v", done)
	}

	if err := m.Install(); err != nil {
		t.Fatalf("Install failed: %v", err)
	}
	if !installed {
		t.Fatal("expected backend Install to be called")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(*events) < 4 {
		t.Fatalf("expected state transition broadcasts, got %d", len(*events))
	}
}

// The scheduled check comes ten seconds after launch, while the reader may already be on the update an earlier check
// found: a download asked for then starts, and the check's answer leaves it alone.
func TestUpdaterDownloadStartsDuringCheck(t *testing.T) {
	for _, answer := range []struct {
		name string
		up   *checkedUpdate
		err  error
	}{
		{"same version", &checkedUpdate{Version: "0.16.0", Handle: "second"}, nil},
		{"up to date", nil, nil},
		{"failure", nil, errors.New("offline")},
	} {
		t.Run(answer.name, func(t *testing.T) {
			checks := 0
			checking, answered, fetched := make(chan struct{}), make(chan struct{}), make(chan struct{})
			m, _, _ := newTestUpdater(&fakeUpdateBackend{
				platform: "desktop", supportsAuto: true, current: "0.15.0", enabled: true,
				checkFn: func(context.Context) (*checkedUpdate, error) {
					if checks++; checks == 1 {
						return &checkedUpdate{Version: "0.16.0", Handle: "first"}, nil
					}
					close(checking)
					<-answered
					return answer.up, answer.err
				},
				downloadFn: func(_ context.Context, handle any, progress func(int64, int64)) error {
					if handle != "first" {
						t.Errorf("downloads %v", handle)
					}
					progress(40, 100)
					<-fetched
					progress(100, 100)
					return nil
				},
			})
			if _, err := m.Check(true); err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			go func() { _, _ = m.Check(false); close(done) }()
			<-checking
			if err := m.Download(); err != nil {
				t.Fatal(err)
			}
			if s := m.State().Status; s != "downloading" {
				t.Fatalf("a download asked for during a check is dropped: %s", s)
			}
			close(answered)
			<-done
			if s := m.State(); s.Status != "downloading" || s.Version != "0.16.0" || s.Checking {
				t.Fatalf("the check's answer moved the download: %+v", s)
			}
			close(fetched)
			waitForStatus(t, m, "downloaded")
		})
	}
}

func TestUpdaterBackgroundFailureStaysQuiet(t *testing.T) {
	b := &fakeUpdateBackend{
		platform: "desktop",
		current:  "0.15.0",
		enabled:  true,
		checkFn: func(context.Context) (*checkedUpdate, error) {
			return nil, errors.New("network unreachable")
		},
	}
	m, _, _ := newTestUpdater(b)
	if _, err := m.Check(false); err == nil {
		t.Fatal("expected error from background check")
	}
	if m.State().Status != "idle" {
		t.Fatalf("background failure should preserve idle status, got %q", m.State().Status)
	}

	if _, err := m.Check(true); err == nil {
		t.Fatal("expected error from manual check")
	}
	if m.State().Status != "error" || m.State().ErrorCode != "check_failed" {
		t.Fatalf("manual failure should set error state, got %+v", m.State())
	}
}

func TestUpdaterAndroidPermissionRetryKeepsDownloaded(t *testing.T) {
	permGranted := false
	installCalls := 0
	b := &fakeUpdateBackend{
		platform:     "android",
		supportsAuto: false,
		current:      "0.15.0",
		enabled:      true,
		checkFn: func(context.Context) (*checkedUpdate, error) {
			return &checkedUpdate{
				Version:           "0.15.1",
				AlreadyDownloaded: true,
				Handle:            "cached-apk",
			}, nil
		},
		installFn: func(any) error {
			installCalls++
			if !permGranted {
				return errInstallPermissionRequired
			}
			return nil
		},
	}

	m, _, _ := newTestUpdater(b)
	s, err := m.Check(true)
	if err != nil || s.Status != "downloaded" {
		t.Fatalf("expected cached android update to land in downloaded, got %+v err=%v", s, err)
	}

	// First install attempt without permission pauses in downloaded with needsInstallPermission=true.
	if err := m.Install(); err != nil {
		t.Fatalf("permission pause should not return fatal error: %v", err)
	}
	s = m.State()
	if s.Status != "downloaded" || !s.NeedsInstallPermission {
		t.Fatalf("expected downloaded + needsInstallPermission, got %+v", s)
	}

	// After permission is granted, Install succeeds and keeps status downloaded so cancel can retry.
	permGranted = true
	if err := m.Install(); err != nil {
		t.Fatalf("second Install failed: %v", err)
	}
	s = m.State()
	if s.Status != "downloaded" || s.NeedsInstallPermission || installCalls != 2 {
		t.Fatalf("unexpected post-install state: %+v calls=%d", s, installCalls)
	}
}

type fakeAndroidNative struct {
	versionCode  int64
	installedAPK string
	installErr   error
}

func (f *fakeAndroidNative) CanInstall() (bool, error)  { return true, nil }
func (f *fakeAndroidNative) OpenInstallSettings() error { return nil }
func (f *fakeAndroidNative) VersionCode() (int64, error) {
	return f.versionCode, nil
}
func (f *fakeAndroidNative) InstallAPK(path string) error {
	f.installedAPK = path
	return f.installErr
}

func TestAndroidUpdateEngineDownloadVerifyReuseCleanup(t *testing.T) {
	apkBytes := []byte("fake-apk-payload-for-sha256-test")
	sumBytes := sha256.Sum256(apkBytes)
	validSHA := hex.EncodeToString(sumBytes[:])

	var srv *httptest.Server
	serveBadSHA := false
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/manifest.json":
			sha := validSHA
			if serveBadSHA {
				sha = "0000000000000000000000000000000000000000000000000000000000000000"
			}
			_ = json.NewEncoder(w).Encode(androidManifest{
				Version:     "0.16.0",
				VersionCode: 1600,
				Notes:       "### Changes\n- Android updater",
				Date:        "2026-12-07T00:00:00Z",
				URL:         srv.URL + "/app.apk",
				Size:        int64(len(apkBytes)),
				SHA256:      sha,
			})
		case "/app.apk":
			_, _ = w.Write(apkBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cacheDir := t.TempDir()
	native := &fakeAndroidNative{versionCode: 1501}
	engine := &androidUpdateEngine{
		manifestURL:    srv.URL + "/manifest.json",
		cacheDir:       func() (string, error) { return cacheDir, nil },
		httpClient:     func() *http.Client { return srv.Client() },
		currentVersion: func() string { return "0.15.1" },
		isDev:          func() bool { return false },
		native:         native,
	}

	// 1. Check finds newer version, not yet downloaded.
	up, err := engine.Check(context.Background())
	if err != nil || up == nil {
		t.Fatalf("Check failed: up=%+v err=%v", up, err)
	}
	if up.Version != "0.16.0" || up.AlreadyDownloaded {
		t.Fatalf("unexpected check result: %+v", up)
	}

	// 2. Download streams, verifies SHA-256, and atomically moves pending.apk -> update.apk.
	var lastDown, lastTotal int64
	if err := engine.Download(context.Background(), up.Handle, func(d, tot int64) {
		lastDown, lastTotal = d, tot
	}); err != nil {
		t.Fatalf("Download failed: %v", err)
	}
	if lastDown != int64(len(apkBytes)) || lastTotal != int64(len(apkBytes)) {
		t.Fatalf("unexpected progress: %d/%d", lastDown, lastTotal)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, "updates", androidPendingAPKName)); !os.IsNotExist(err) {
		t.Fatal("pending.apk should be renamed away after download")
	}

	// 3. Subsequent check detects verified cache reuse (AlreadyDownloaded == true).
	up2, err := engine.Check(context.Background())
	if err != nil || up2 == nil || !up2.AlreadyDownloaded {
		t.Fatalf("expected AlreadyDownloaded=true on cache reuse, got %+v err=%v", up2, err)
	}

	// 4. Install invokes native bridge with cached update.apk.
	if err := engine.Install(up2.Handle); err != nil {
		t.Fatalf("Install failed: %v", err)
	}
	wantPath := filepath.Join(cacheDir, "updates", androidReadyAPKName)
	if native.installedAPK != wantPath {
		t.Fatalf("expected InstallAPK(%q), got %q", wantPath, native.installedAPK)
	}

	// 4b. Permission pause preserves cached update.apk; signature mismatch deletes it.
	native.installErr = errInstallPermissionRequired
	if err := engine.Install(up2.Handle); !errors.Is(err, errInstallPermissionRequired) {
		t.Fatalf("expected errInstallPermissionRequired, got %v", err)
	}
	if _, err := os.Stat(wantPath); err != nil {
		t.Fatal("permission pause must preserve cached update.apk")
	}
	native.installErr = errUpdateSignatureMismatch
	if err := engine.Install(up2.Handle); !errors.Is(err, errUpdateSignatureMismatch) {
		t.Fatalf("expected errUpdateSignatureMismatch, got %v", err)
	}
	if _, err := os.Stat(wantPath); !os.IsNotExist(err) {
		t.Fatal("signature mismatch must delete untrusted cached update.apk")
	}
	native.installErr = nil

	// 4c. The refused APK is remembered: checking the same manifest reports the refusal, no download offered.
	if again, err := engine.Check(context.Background()); !errors.Is(err, errUpdateSignatureMismatch) || again != nil {
		t.Fatalf("expected the remembered signature refusal, got up=%+v err=%v", again, err)
	}
	if err := os.Remove(filepath.Join(cacheDir, "updates", androidRejectedFileName)); err != nil {
		t.Fatalf("rejected.json should exist after a refusal: %v", err)
	}
	if err := engine.Download(context.Background(), up.Handle, nil); err != nil {
		t.Fatalf("re-download after cache eviction failed: %v", err)
	}

	// 5. After upgrading to 0.16.0 (versionCode 1600), Prepare() cleans up update.apk & update.meta.json.
	native.versionCode = 1600
	engine.Prepare()
	if _, err := os.Stat(wantPath); !os.IsNotExist(err) {
		t.Fatal("expected Prepare to delete obsolete update.apk after upgrade")
	}

	// 6. SHA-256 mismatch rejects download and removes pending.apk.
	native.versionCode = 1501
	serveBadSHA = true
	badUp, err := engine.Check(context.Background())
	if err != nil || badUp == nil {
		t.Fatalf("Check (bad sha) failed: %v", err)
	}
	err = engine.Download(context.Background(), badUp.Handle, nil)
	if !errors.Is(err, errUpdateChecksumMismatch) {
		t.Fatalf("expected errUpdateChecksumMismatch, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, "updates", androidPendingAPKName)); !os.IsNotExist(err) {
		t.Fatal("pending.apk should be removed on checksum mismatch")
	}
}

func TestAndroidRefusalIsRememberedPerAPK(t *testing.T) {
	apk := []byte("apk-signed-with-another-key")
	fixed := []byte("apk-signed-with-the-right-key")
	served := apk
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sum := sha256.Sum256(served)
		switch r.URL.Path {
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(androidManifest{
				Version: "0.0.2", VersionCode: 2, URL: srv.URL + "/app.apk",
				Size: int64(len(served)), SHA256: hex.EncodeToString(sum[:]),
			})
		case "/app.apk":
			_, _ = w.Write(served)
		}
	}))
	defer srv.Close()

	cacheDir := t.TempDir()
	native := &fakeAndroidNative{versionCode: 1}
	engine := &androidUpdateEngine{
		manifestURL:    srv.URL + "/manifest.json",
		cacheDir:       func() (string, error) { return cacheDir, nil },
		httpClient:     func() *http.Client { return srv.Client() },
		currentVersion: func() string { return "0.0.1" },
		isDev:          func() bool { return false },
		native:         native,
	}
	m, _, _ := newTestUpdater(engine)

	if s, err := m.Check(true); err != nil || s.Status != "available" {
		t.Fatalf("first check: status=%q err=%v", s.Status, err)
	}
	_ = m.Download()
	waitForStatus(t, m, "downloaded")
	native.installErr = errUpdateSignatureMismatch
	if err := m.Install(); !errors.Is(err, errUpdateSignatureMismatch) {
		t.Fatalf("install: %v", err)
	}

	// A manual check reports the refusal; a background check (as after a relaunch) stays quiet: no red dot.
	if s, _ := m.Check(true); s.Status != "error" || s.ErrorCode != "signature_mismatch" {
		t.Fatalf("manual check after refusal: %+v", s)
	}
	restarted, _, _ := newTestUpdater(engine)
	restarted.backend.Prepare()
	if s, _ := restarted.Check(false); s.Status != "idle" {
		t.Fatalf("background check after relaunch should stay idle, got %+v", s)
	}

	// The server publishes a different APK for the same version: it is offered again.
	served = fixed
	if s, err := restarted.Check(true); err != nil || s.Status != "available" {
		t.Fatalf("check after a fixed APK: status=%q err=%v", s.Status, err)
	}

	// Once a version at or past the refused one is installed, the memory is dropped.
	native.versionCode = 2
	engine.Prepare()
	if _, err := os.Stat(filepath.Join(cacheDir, "updates", androidRejectedFileName)); !os.IsNotExist(err) {
		t.Fatal("Prepare should drop the refusal once the installed version reaches it")
	}
}

func TestUpdaterCheckKeepsLastResultWhileChecking(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{})
	b := &fakeUpdateBackend{platform: "android", current: "0.0.1", enabled: true}
	b.checkFn = func(ctx context.Context) (*checkedUpdate, error) {
		close(entered)
		<-release
		return nil, errUpdateSignatureMismatch
	}
	m, events, mu := newTestUpdater(b)
	m.state.Status = "error"
	m.state.ErrorCode = "signature_mismatch"

	done := make(chan UpdateState)
	go func() { s, _ := m.Check(true); done <- s }()
	<-entered
	mid := m.State()
	if !mid.Checking || mid.Status != "error" || mid.ErrorCode != "signature_mismatch" {
		t.Fatalf("a check in flight should keep the last result beside Checking, got %+v", mid)
	}
	if again, _ := m.Check(true); !again.Checking {
		t.Fatalf("a second check while one runs should be a no-op, got %+v", again)
	}
	close(release)
	end := <-done
	if end.Checking || end.Status != "error" || end.ErrorCode != "signature_mismatch" {
		t.Fatalf("after the check: %+v", end)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, s := range *events {
		if s.Status != "error" {
			t.Fatalf("no broadcast should leave the error result while re-checking, got %+v", s)
		}
	}
}

func TestUpdaterHelpers(t *testing.T) {
	if got := androidVersionCode("0.15.1"); got != 1501 {
		t.Fatalf("androidVersionCode(0.15.1) = %d, want 1501", got)
	}
	if got := androidVersionCode("1.2.3-beta.1"); got != 10203 {
		t.Fatalf("androidVersionCode(1.2.3-beta.1) = %d, want 10203", got)
	}
	if got := sanitizedProxySummary("http://user:secret@proxy.example:8080"); got != "http://proxy.example:8080" {
		t.Fatalf("sanitizedProxySummary leaked credentials: %q", got)
	}
	if got := sanitizedProxySummary(""); got != "system" {
		t.Fatalf("sanitizedProxySummary('') = %q, want system", got)
	}
	if got := checkForUpdatesMenuLabel("zh-CN"); got != "检查更新…" {
		t.Fatalf("unexpected zh label: %q", got)
	}
	if got := checkForUpdatesMenuLabel("en-US"); got != "Check for Updates…" {
		t.Fatalf("unexpected en label: %q", got)
	}
}

func TestUpdaterStopCancelsInFlightDownload(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	b := &fakeUpdateBackend{
		platform: "desktop",
		current:  "0.15.0",
		enabled:  true,
		checkFn: func(context.Context) (*checkedUpdate, error) {
			return &checkedUpdate{Version: "0.15.1", Handle: "rel"}, nil
		},
		downloadFn: func(ctx context.Context, _ any, _ func(int64, int64)) error {
			close(started)
			<-ctx.Done()
			close(cancelled)
			return ctx.Err()
		},
	}
	m, _, _ := newTestUpdater(b)
	if _, err := m.Check(true); err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if err := m.Download(); err != nil {
		t.Fatalf("Download failed: %v", err)
	}
	<-started
	m.Stop()
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop() did not cancel in-flight download context")
	}
}
