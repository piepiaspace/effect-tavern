// Unified in-app updater state machine for desktop (mygo.Updater) and Android (direct APK).
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/preferences"
)

const (
	prefAutoCheck     = "updater.autoCheck"
	prefAutoDownload  = "updater.autoDownload"
	prefLastCheckedAt = "updater.lastCheckedAt"

	updaterInitialDelay = 10 * time.Second
	updaterInterval     = 24 * time.Hour
	updaterLogMaxBytes  = 512 * 1024
)

// Coded errors shared between platform backends and the state machine.
var (
	errInstallPermissionRequired = errors.New("install permission required")
	errUpdatePackageMismatch     = errors.New("apk package mismatch")
	errUpdateVersionNotNewer     = errors.New("apk version is not newer")
	errUpdateSignatureMismatch   = errors.New("apk signing certificate mismatch")
	errUpdateChecksumMismatch    = errors.New("update checksum mismatch")
	errUpdateInvalidAPK          = errors.New("invalid apk archive")
)

// UpdateState is the snapshot sent to the page over MyGo IPC (client/src/host.ts UpdateState).
type UpdateState struct {
	Status                 string `json:"status"`
	Platform               string `json:"platform"`
	CurrentVersion         string `json:"currentVersion"`
	Version                string `json:"version,omitempty"`
	Notes                  string `json:"notes,omitempty"`
	Date                   string `json:"date,omitempty"`
	Downloaded             int64  `json:"downloaded,omitempty"`
	Total                  int64  `json:"total,omitempty"`
	DisabledReason         string `json:"disabledReason,omitempty"`
	ErrorCode              string `json:"errorCode,omitempty"`
	Error                  string `json:"error,omitempty"`
	LastCheckedAt          string `json:"lastCheckedAt,omitempty"`
	SupportsAutoDownload   bool   `json:"supportsAutoDownload"`
	AutoCheck              bool   `json:"autoCheck"`
	AutoDownload           bool   `json:"autoDownload"`
	NeedsInstallPermission bool   `json:"needsInstallPermission,omitempty"`
	// Checking marks a check in flight. It sits beside Status, which keeps the last known result, so the page
	// and its update dot hold still while a check runs.
	Checking bool `json:"checking,omitempty"`
}

// UpdatePrefs holds user-configurable updater toggles.
type UpdatePrefs struct {
	AutoCheck    *bool `json:"autoCheck,omitempty"`
	AutoDownload *bool `json:"autoDownload,omitempty"`
}

type checkedUpdate struct {
	Version           string
	Notes             string
	Date              string
	AlreadyDownloaded bool
	Handle            any
}

type updateBackend interface {
	Platform() string
	SupportsAutoDownload() bool
	CurrentVersion() string
	Enabled() (bool, string)
	Prepare()
	Check(ctx context.Context) (*checkedUpdate, error)
	Download(ctx context.Context, handle any, progress func(downloaded, total int64)) error
	Install(handle any) error
	OpenInstallPermissionSettings() error
}

var (
	evUpdateState = mygo.NewEvent[UpdateState]("tavern:update-state")
	evOpenUpdate  = mygo.NewEvent[bool]("tavern:open-update")
)

type updaterManager struct {
	mu      sync.Mutex
	backend updateBackend
	state   UpdateState
	pending any
	// downloads counts the downloads started, for a check to see that one began while it was asking.
	downloads int

	// Hooks overridden in tests.
	broadcastState func(UpdateState)
	broadcastOpen  func()
	loadPrefs      func() (autoCheck bool, autoDownload bool, lastCheckedAt string)
	savePref       func(key string, val any) error
	logf           func(format string, args ...any)
	now            func() time.Time

	stopCh chan struct{}
	wakeCh chan struct{}
	once   sync.Once
}

func (m *updaterManager) contextWithStop() (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		select {
		case <-m.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

var (
	appUpdaterMu sync.Mutex
	appUpdater   *updaterManager
)

func getUpdater() *updaterManager {
	appUpdaterMu.Lock()
	defer appUpdaterMu.Unlock()
	if appUpdater == nil {
		appUpdater = newUpdaterManager(newPlatformUpdateBackend())
	}
	return appUpdater
}

func newUpdaterManager(backend updateBackend) *updaterManager {
	m := &updaterManager{
		backend: backend,
		broadcastState: func(s UpdateState) {
			_ = evUpdateState.Broadcast(s)
		},
		broadcastOpen: func() {
			_ = evOpenUpdate.Broadcast(true)
		},
		loadPrefs: loadUpdaterPrefs,
		savePref:  preferences.Set,
		logf:      writeUpdaterLog,
		now:       time.Now,
		stopCh:    make(chan struct{}),
		wakeCh:    make(chan struct{}, 1),
	}
	m.initState()
	return m
}

func (m *updaterManager) initState() {
	autoCheck, autoDownload, lastCheckedAt := m.loadPrefs()
	supportsAuto := m.backend.SupportsAutoDownload()
	if !supportsAuto {
		autoDownload = false
	}
	enabled, reason := m.backend.Enabled()
	status := "idle"
	if !enabled {
		status = "disabled"
	}
	m.state = UpdateState{
		Status:               status,
		Platform:             m.backend.Platform(),
		CurrentVersion:       m.backend.CurrentVersion(),
		DisabledReason:       reason,
		LastCheckedAt:        lastCheckedAt,
		SupportsAutoDownload: supportsAuto,
		AutoCheck:            autoCheck,
		AutoDownload:         autoDownload,
	}
}

func (m *updaterManager) Start() {
	m.once.Do(func() {
		m.backend.Prepare()
		m.mu.Lock()
		// Re-evaluate enabled after Prepare in case platform setup changed anything.
		enabled, reason := m.backend.Enabled()
		if !enabled {
			m.state.Status = "disabled"
			m.state.DisabledReason = reason
		} else if m.state.Status == "disabled" {
			m.state.Status = "idle"
			m.state.DisabledReason = ""
		}
		m.mu.Unlock()
		m.logf("updater started: platform=%s version=%s status=%s reason=%s autoCheck=%v autoDownload=%v proxy=%s",
			m.state.Platform, m.state.CurrentVersion, m.state.Status, m.state.DisabledReason,
			m.state.AutoCheck, m.state.AutoDownload, sanitizedProxySummary(defaultAppProxy()))
		go m.schedulerLoop()
	})
}

func (m *updaterManager) Stop() {
	select {
	case <-m.stopCh:
	default:
		close(m.stopCh)
	}
}

func (m *updaterManager) schedulerLoop() {
	initial := time.NewTimer(updaterInitialDelay)
	defer initial.Stop()
	select {
	case <-m.stopCh:
		return
	case <-initial.C:
	}

	for {
		m.mu.Lock()
		shouldCheck := m.state.Status != "disabled" && m.state.AutoCheck
		m.mu.Unlock()
		if shouldCheck {
			_, _ = m.Check(false)
		}

		timer := time.NewTimer(updaterInterval)
		select {
		case <-m.stopCh:
			timer.Stop()
			return
		case <-m.wakeCh:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (m *updaterManager) State() UpdateState {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

func (m *updaterManager) SetPrefs(prefs UpdatePrefs) (UpdateState, error) {
	m.mu.Lock()
	changedSchedule := false
	if prefs.AutoCheck != nil && m.state.AutoCheck != *prefs.AutoCheck {
		m.state.AutoCheck = *prefs.AutoCheck
		changedSchedule = true
		if err := m.savePref(prefAutoCheck, m.state.AutoCheck); err != nil {
			m.logf("failed to save autoCheck preference: %v", err)
		}
	}
	if prefs.AutoDownload != nil && m.state.SupportsAutoDownload && m.state.AutoDownload != *prefs.AutoDownload {
		m.state.AutoDownload = *prefs.AutoDownload
		if err := m.savePref(prefAutoDownload, m.state.AutoDownload); err != nil {
			m.logf("failed to save autoDownload preference: %v", err)
		}
	}
	snap := m.state
	m.mu.Unlock()

	m.logf("prefs updated: autoCheck=%v autoDownload=%v", snap.AutoCheck, snap.AutoDownload)
	m.broadcastState(snap)
	if changedSchedule && snap.AutoCheck {
		select {
		case m.wakeCh <- struct{}{}:
		default:
		}
	}
	return snap, nil
}

func (m *updaterManager) Check(manual bool) (UpdateState, error) {
	m.mu.Lock()
	if m.state.Status == "disabled" {
		snap := m.state
		m.mu.Unlock()
		return snap, nil
	}
	if m.state.Checking || m.state.Status == "downloading" {
		snap := m.state
		m.mu.Unlock()
		return snap, nil
	}
	if m.state.Status == "downloaded" && !manual {
		snap := m.state
		m.mu.Unlock()
		return snap, nil
	}
	prev := m.state
	downloads := m.downloads
	m.state.Checking = true
	checkingSnap := m.state
	m.mu.Unlock()

	m.broadcastState(checkingSnap)
	m.logf("checking for updates (manual=%v, proxy=%s)", manual, sanitizedProxySummary(defaultAppProxy()))

	baseCtx, stopCancel := m.contextWithStop()
	defer stopCancel()
	ctx, cancel := context.WithTimeout(baseCtx, 45*time.Second)
	defer cancel()
	up, err := m.backend.Check(ctx)

	m.mu.Lock()
	m.state.Checking = false
	if m.downloads != downloads {
		// The reader took the update already found while this check was asking: the state is the download's now.
		snap := m.state
		m.broadcastState(snap)
		m.mu.Unlock()
		m.logf("update check (manual=%v) gave way to a download: %v", manual, err)
		return snap, nil
	}
	if err != nil {
		m.logf("update check failed (manual=%v): %v", manual, err)
		if !manual {
			// Background check failure: keep current state (including any prefs changed mid-flight).
			snap := m.state
			m.mu.Unlock()
			m.broadcastState(snap)
			return snap, err
		}
		m.state.Status = "error"
		m.state.ErrorCode = classifyUpdateError(err, "check_failed")
		m.state.Error = err.Error()
		snap := m.state
		m.mu.Unlock()
		m.broadcastState(snap)
		return snap, err
	}

	checkedAt := m.now().UTC().Format(time.RFC3339)
	m.state.LastCheckedAt = checkedAt
	_ = m.savePref(prefLastCheckedAt, checkedAt)

	if up == nil {
		m.pending = nil
		m.state.Status = "up_to_date"
		m.state.Version = ""
		m.state.Notes = ""
		m.state.Date = ""
		m.state.Downloaded = 0
		m.state.Total = 0
		m.state.Error = ""
		m.state.ErrorCode = ""
		m.state.NeedsInstallPermission = false
		snap := m.state
		m.mu.Unlock()
		m.logf("up to date (current=%s)", snap.CurrentVersion)
		m.broadcastState(snap)
		return snap, nil
	}

	// If this same version was already downloaded, keep downloaded state.
	if prev.Status == "downloaded" && prev.Version == up.Version && m.pending != nil {
		m.state.Status = "downloaded"
		m.state.Version = up.Version
		m.state.Notes = up.Notes
		m.state.Date = up.Date
		snap := m.state
		m.mu.Unlock()
		m.logf("update %s already downloaded", up.Version)
		m.broadcastState(snap)
		return snap, nil
	}

	m.pending = up.Handle
	m.state.Version = up.Version
	m.state.Notes = up.Notes
	m.state.Date = up.Date
	m.state.Downloaded = 0
	m.state.Total = 0
	m.state.Error = ""
	m.state.ErrorCode = ""
	m.state.NeedsInstallPermission = false
	if up.AlreadyDownloaded {
		m.state.Status = "downloaded"
	} else {
		m.state.Status = "available"
	}
	shouldAutoDownload := !manual && !up.AlreadyDownloaded && m.state.AutoDownload && m.state.SupportsAutoDownload
	snap := m.state
	m.broadcastState(snap) // under the lock, so that it is not told after the download it allows
	m.mu.Unlock()

	m.logf("update found: version=%s alreadyDownloaded=%v autoDownload=%v", up.Version, up.AlreadyDownloaded, shouldAutoDownload)
	if shouldAutoDownload {
		_ = m.Download()
	}
	return snap, nil
}

func (m *updaterManager) Download() error {
	m.mu.Lock()
	if m.state.Status == "disabled" {
		m.mu.Unlock()
		return errors.New("updates are disabled")
	}
	if m.state.Status == "downloading" || m.state.Status == "downloaded" {
		m.mu.Unlock()
		return nil
	}
	if m.pending == nil {
		m.mu.Unlock()
		return errors.New("no update available to download")
	}
	handle := m.pending
	version := m.state.Version
	m.downloads++
	m.state.Status = "downloading"
	m.state.Downloaded = 0
	m.state.Total = 0
	m.state.Error = ""
	m.state.ErrorCode = ""
	m.state.NeedsInstallPermission = false
	m.broadcastState(m.state)
	m.mu.Unlock()

	m.logf("starting download for version=%s proxy=%s", version, sanitizedProxySummary(defaultAppProxy()))

	go func() {
		ctx, cancel := m.contextWithStop()
		defer cancel()
		var lastEmit time.Time
		err := m.backend.Download(ctx, handle, func(downloaded, total int64) {
			now := m.now()
			emit := total > 0 && downloaded >= total || now.Sub(lastEmit) >= 120*time.Millisecond
			m.mu.Lock()
			if m.state.Status != "downloading" {
				m.mu.Unlock()
				return
			}
			m.state.Downloaded = downloaded
			m.state.Total = total
			s := m.state
			m.mu.Unlock()
			if emit {
				lastEmit = now
				m.broadcastState(s)
			}
		})

		m.mu.Lock()
		if err != nil {
			m.state.Status = "error"
			m.state.ErrorCode = classifyUpdateError(err, "download_failed")
			m.state.Error = err.Error()
			s := m.state
			m.mu.Unlock()
			m.logf("download failed for version=%s: %v", version, err)
			m.broadcastState(s)
			return
		}
		m.state.Status = "downloaded"
		if m.state.Total > 0 {
			m.state.Downloaded = m.state.Total
		}
		m.state.Error = ""
		m.state.ErrorCode = ""
		m.state.NeedsInstallPermission = false
		s := m.state
		m.mu.Unlock()
		m.logf("download completed for version=%s", version)
		m.broadcastState(s)
	}()

	return nil
}

func (m *updaterManager) Install() error {
	m.mu.Lock()
	if m.state.Status != "downloaded" || m.pending == nil {
		m.mu.Unlock()
		return errors.New("no downloaded update ready to install")
	}
	handle := m.pending
	version := m.state.Version
	m.mu.Unlock()

	m.logf("installing update version=%s", version)
	if err := m.backend.Install(handle); err != nil {
		if errors.Is(err, errInstallPermissionRequired) {
			m.mu.Lock()
			m.state.NeedsInstallPermission = true
			s := m.state
			m.mu.Unlock()
			m.logf("install paused: unknown-sources permission required")
			m.broadcastState(s)
			return nil
		}
		m.mu.Lock()
		m.state.Status = "error"
		m.state.ErrorCode = classifyUpdateError(err, "install_failed")
		m.state.Error = err.Error()
		s := m.state
		m.mu.Unlock()
		m.logf("install failed for version=%s: %v", version, err)
		m.broadcastState(s)
		return err
	}
	// On desktop, Install triggers Relaunch(). On Android, launching the system installer does not
	// guarantee completion (the user may cancel), so state stays "downloaded" for retry.
	m.mu.Lock()
	if m.state.NeedsInstallPermission {
		m.state.NeedsInstallPermission = false
		s := m.state
		m.mu.Unlock()
		m.broadcastState(s)
	} else {
		m.mu.Unlock()
	}
	return nil
}

func (m *updaterManager) OpenInstallPermissionSettings() error {
	m.logf("opening install permission settings")
	return m.backend.OpenInstallPermissionSettings()
}

func (m *updaterManager) TriggerFromMenu() {
	m.broadcastOpen()
}

func classifyUpdateError(err error, fallback string) string {
	switch {
	case errors.Is(err, errInstallPermissionRequired):
		return "permission_denied"
	case errors.Is(err, errUpdatePackageMismatch):
		return "package_mismatch"
	case errors.Is(err, errUpdateVersionNotNewer):
		return "version_not_newer"
	case errors.Is(err, errUpdateSignatureMismatch):
		return "signature_mismatch"
	case errors.Is(err, errUpdateChecksumMismatch):
		return "checksum_mismatch"
	case errors.Is(err, errUpdateInvalidAPK):
		return "invalid_apk"
	default:
		return fallback
	}
}

func loadUpdaterPrefs() (autoCheck bool, autoDownload bool, lastCheckedAt string) {
	autoCheck = true
	var ac bool
	if preferences.Get(prefAutoCheck, &ac) {
		autoCheck = ac
	}
	var ad bool
	if preferences.Get(prefAutoDownload, &ad) {
		autoDownload = ad
	}
	var lc string
	if preferences.Get(prefLastCheckedAt, &lc) {
		lastCheckedAt = lc
	}
	return autoCheck, autoDownload, lastCheckedAt
}

func sanitizedProxySummary(raw string) string {
	if raw == "" {
		return "system"
	}
	if raw == "direct" {
		return "direct"
	}
	u, err := parseProxy(raw)
	if err != nil {
		return "custom(invalid)"
	}
	clean := &url.URL{Scheme: u.Scheme, Host: u.Host}
	return clean.String()
}

var updaterLogMu sync.Mutex

func writeUpdaterLog(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	line := fmt.Sprintf("[%s] %s\n", time.Now().UTC().Format(time.RFC3339), msg)
	updaterLogMu.Lock()
	defer updaterLogMu.Unlock()

	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil || dir == "" {
		log.Print("updater: ", msg)
		return
	}
	p := filepath.Join(dir, "updater.log")
	if info, err := os.Stat(p); err == nil && info.Size() > updaterLogMaxBytes {
		_ = os.Truncate(p, 0)
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		log.Print("updater: ", msg)
		return
	}
	defer f.Close()
	_, _ = f.WriteString(line)
}

// Host bindings for the unified updater.

func (Host) UpdateState() UpdateState {
	return getUpdater().State()
}

func (Host) CheckForUpdates() (UpdateState, error) {
	return getUpdater().Check(true)
}

func (Host) DownloadUpdate() error {
	return getUpdater().Download()
}

func (Host) InstallUpdate() error {
	return getUpdater().Install()
}

func (Host) SetUpdatePrefs(prefs UpdatePrefs) (UpdateState, error) {
	return getUpdater().SetPrefs(prefs)
}

func (Host) OpenInstallPermissionSettings() error {
	return getUpdater().OpenInstallPermissionSettings()
}
