// The desktop's live loopback (#352, M4): an outside agent (Claude Code, Codex) reaches the tavern running in this app
// at http://127.0.0.1:<port>/mcp, the very server in the page, through loopback_bridge.go. Off until the player turns
// it on in the settings. The listener binds 127.0.0.1 alone and lets a request through four checks: the Host is the
// authority it bound (a page of another site resolving its own name here, DNS rebinding, names another), an Origin
// is absent or its own (a browser page posting across sites sends one), the body is at most 2 MiB, and the token in
// a Bearer header matches, compared in constant time. The token is minted on the first turning on and kept, with the
// port, in preferences.json (the app's user data directory, a file only the user may read), so a client configured
// once keeps working across launches until the player renews it.
//
// Phones have none of it: an agent that could use it runs on a computer, and a phone's system ends an app's listener
// with the app in the background anyway. The page still opens its inbox there and Go closes it at once.
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/preferences"
)

// loopbackPath is the one path the listener passes on: the MCP endpoint of the server in the page.
const loopbackPath = "/mcp"

// loopbackMaxBody is the largest request body let in.
const loopbackMaxBody = 2 << 20

// loopbackDefaultPort is the port tried when the player turns the listener on for the first time; one in use then
// gives way to a free one the system picks. Either is kept from then on.
const loopbackDefaultPort = 47321

// loopbackKey names the settings in preferences.json.
const loopbackKey = "loopback"

type loopbackPrefs struct {
	Enabled bool   `json:"enabled"`
	Port    int    `json:"port,omitempty"`
	Token   string `json:"token,omitempty"`
}

// LoopbackProblem is why a listener turned on is not listening.
type LoopbackProblem string

const (
	// LoopbackPortBusy is the port taken by another program.
	LoopbackPortBusy LoopbackProblem = "port-busy"
	// LoopbackFailed is any other failure to listen.
	LoopbackFailed LoopbackProblem = "failed"
)

// LoopbackState is the listener as the settings show it.
type LoopbackState struct {
	// Available is false where the app has no loopback (phones).
	Available bool `json:"available"`
	Enabled   bool `json:"enabled"`
	Listening bool `json:"listening"`
	// Port is the one kept, 0 until the listener was first turned on; URL and Token are what a client is given.
	Port    int             `json:"port,omitempty"`
	URL     string          `json:"url,omitempty"`
	Token   string          `json:"token,omitempty"`
	Problem LoopbackProblem `json:"problem,omitempty"`
}

type loopback struct {
	mu        sync.Mutex
	available bool
	prefs     loopbackPrefs
	srv       *http.Server
	ln        net.Listener
	problem   LoopbackProblem
	bridge    *loopbackBridge
	// replaced by tests
	save   func(loopbackPrefs) error
	listen func(addr string) (net.Listener, error)
}

var (
	appLoopbackOnce sync.Once
	appLoopback     *loopback
)

func getLoopback() *loopback {
	appLoopbackOnce.Do(func() {
		var prefs loopbackPrefs
		preferences.Get(loopbackKey, &prefs)
		appLoopback = newLoopback(!phone(runtime.GOOS), prefs, func(p loopbackPrefs) error { return preferences.Set(loopbackKey, p) })
	})
	return appLoopback
}

func newLoopback(available bool, prefs loopbackPrefs, save func(loopbackPrefs) error) *loopback {
	return &loopback{
		available: available,
		prefs:     prefs,
		bridge:    newLoopbackBridge(),
		save:      save,
		listen:    func(addr string) (net.Listener, error) { return net.Listen("tcp4", addr) },
	}
}

// start brings up the listener the player left on, as the app starts.
func (l *loopback) start() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.available && l.prefs.Enabled {
		l.upLocked()
	}
}

// stop takes the listener down as the app quits, cutting what it carries.
func (l *loopback) stop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.downLocked()
}

func (l *loopback) stateLocked() LoopbackState {
	s := LoopbackState{Available: l.available}
	if !l.available {
		return s
	}
	s.Enabled, s.Listening, s.Port, s.Token, s.Problem = l.prefs.Enabled, l.srv != nil, l.prefs.Port, l.prefs.Token, l.problem
	if s.Port != 0 {
		s.URL = "http://" + loopbackAuthority(s.Port) + loopbackPath
	}
	return s
}

func (l *loopback) state() LoopbackState {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.stateLocked()
}

func loopbackAuthority(port int) string { return "127.0.0.1:" + strconv.Itoa(port) }

// addrInUse: the port is another's. Windows says so with its own number, WSAEADDRINUSE, which no Unix uses.
func addrInUse(err error) bool {
	var errno syscall.Errno
	return errors.As(err, &errno) && (errno == syscall.EADDRINUSE || errno == 10048)
}

// mint is a new token: 32 random bytes, in URL-safe base64.
func mintLoopbackToken() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b) // never fails (crypto/rand)
	return base64.RawURLEncoding.EncodeToString(b)
}

// change keeps next and puts it in force: the listener goes down and, if next is on, up again under its port and
// token, which cuts the connections the old ones let in. Nothing changes when next cannot be kept.
func (l *loopback) change(next loopbackPrefs) (LoopbackState, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.available {
		return l.stateLocked(), errors.New("this device has no loopback for outside agents")
	}
	if next.Enabled && next.Token == "" {
		next.Token = mintLoopbackToken()
	}
	if err := l.save(next); err != nil {
		return l.stateLocked(), fmt.Errorf("the loopback settings could not be saved: %w", err)
	}
	l.prefs = next
	l.downLocked()
	if next.Enabled {
		l.upLocked()
	}
	return l.stateLocked(), nil
}

func (l *loopback) setEnabled(on bool) (LoopbackState, error) {
	l.mu.Lock()
	next := l.prefs
	l.mu.Unlock()
	next.Enabled = on
	return l.change(next)
}

// setPort keeps port for the listener; 0 asks the system for a free one, kept once it is known.
func (l *loopback) setPort(port int) (LoopbackState, error) {
	if port != 0 && (port < 1024 || port > 65535) {
		return l.state(), fmt.Errorf("the port is 1024 to 65535, not %d", port)
	}
	l.mu.Lock()
	next := l.prefs
	l.mu.Unlock()
	next.Port = port
	return l.change(next)
}

// renewToken mints a token in place of the one clients were given, which no longer opens the door.
func (l *loopback) renewToken() (LoopbackState, error) {
	l.mu.Lock()
	next := l.prefs
	l.mu.Unlock()
	next.Token = mintLoopbackToken()
	return l.change(next)
}

func (l *loopback) upLocked() {
	l.problem = ""
	port := l.prefs.Port
	if port == 0 {
		port = loopbackDefaultPort
	}
	ln, err := l.listen(loopbackAuthority(port))
	if err != nil && l.prefs.Port == 0 && addrInUse(err) {
		ln, err = l.listen(loopbackAuthority(0)) // the first time: whatever port is free
	}
	if err != nil {
		l.problem = LoopbackFailed
		if addrInUse(err) {
			l.problem = LoopbackPortBusy
		}
		log.Print("the loopback for outside agents could not listen: ", err)
		return
	}
	if bound := ln.Addr().(*net.TCPAddr).Port; bound != l.prefs.Port {
		next := l.prefs
		next.Port = bound
		if err := l.save(next); err != nil {
			log.Print("the loopback's port could not be kept for the next launch: ", err)
		}
		l.prefs = next
	}
	l.ln = ln
	l.srv = &http.Server{
		Handler:           loopbackDoor(l.prefs.Port, l.prefs.Token, http.HandlerFunc(l.pass)),
		ReadHeaderTimeout: 10 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(io.Discard, "", 0), // a client going away mid-stream is no news
	}
	go l.srv.Serve(ln)
}

func (l *loopback) downLocked() {
	if l.srv != nil {
		l.srv.Close()
		l.srv = nil
	}
	if l.ln != nil {
		// Close the listener directly too: if downLocked runs before go l.srv.Serve(ln) registers ln, srv.Close alone leaves it open.
		_ = l.ln.Close()
		l.ln = nil
	}
}

// pass hands a request the door let in to the page, its body read whole first.
func (l *loopback) pass(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, loopbackMaxBody))
	if err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			http.Error(w, "The request body is over 2 MiB.", http.StatusRequestEntityTooLarge)
		}
		return
	}
	l.bridge.exchange(w, r, body)
}

// loopbackDoor lets a request through to next only when it is meant for this listener, from no browser page, small
// enough, and carries the token.
func loopbackDoor(port int, token string, next http.Handler) http.Handler {
	authority := loopbackAuthority(port)
	origin := "http://" + authority
	want := sha256.Sum256([]byte(token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != authority {
			http.Error(w, "This listener answers "+authority+" alone.", http.StatusForbidden)
			return
		}
		if o := r.Header.Values("Origin"); len(o) > 0 && (len(o) > 1 || o[0] != origin) {
			http.Error(w, "Browser pages may not call this listener.", http.StatusForbidden)
			return
		}
		auth := r.Header.Values("Authorization")
		scheme, presented, _ := strings.Cut(strings.Join(auth, ""), " ")
		got := sha256.Sum256([]byte(presented))
		// both digests always compared, so the time taken says nothing of how much of the token matched
		if ok := subtle.ConstantTimeCompare(got[:], want[:]) == 1; !ok || len(auth) != 1 || !strings.EqualFold(scheme, "Bearer") || token == "" {
			w.Header().Set("WWW-Authenticate", `Bearer realm="Effect Tavern"`)
			http.Error(w, "The token is missing or wrong: copy it again from Effect Tavern's settings.", http.StatusUnauthorized)
			return
		}
		if r.URL.Path != loopbackPath {
			http.NotFound(w, r)
			return
		}
		if r.ContentLength > loopbackMaxBody {
			http.Error(w, "The request body is over 2 MiB.", http.StatusRequestEntityTooLarge)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// LoopbackState answers the loopback as the settings show it.
func (Host) LoopbackState() LoopbackState { return getLoopback().state() }

// SetLoopbackEnabled turns the loopback on or off, minting its token the first time.
func (Host) SetLoopbackEnabled(on bool) (LoopbackState, error) { return getLoopback().setEnabled(on) }

// SetLoopbackPort keeps the loopback's port (0: one the system finds free) and listens there if it is on.
func (Host) SetLoopbackPort(port int) (LoopbackState, error) { return getLoopback().setPort(port) }

// RenewLoopbackToken replaces the loopback's token: clients given the old one are let in no more.
func (Host) RenewLoopbackToken() (LoopbackState, error) { return getLoopback().renewToken() }

// ServeLoopback is the page's inbox for outside requests, open for as long as the page is (loopback_bridge.go). A
// device with no loopback closes it at once.
func (Host) ServeLoopback(ctx context.Context, inbox *mygo.Channel[LoopbackMessage]) {
	if l := getLoopback(); l.available {
		l.bridge.serve(ctx, inbox.Send)
	}
}

// AnswerLoopback is the page's streaming answer to the outside request id: head, then the body as the page sends it.
// The page's close of body is the answer's whole end; its abort of the call, or its going away, cuts it short.
func (Host) AnswerLoopback(ctx context.Context, id string, head LoopbackHead, body *mygo.Source[[]byte]) error {
	return getLoopback().bridge.answer(id, head, body.Recv, body.Close)
}

// AnswerLoopbackInline is the page's single-shot answer to the outside request id: head and the whole body together,
// without opening a streaming source.
func (Host) AnswerLoopbackInline(ctx context.Context, id string, head LoopbackHead) error {
	return getLoopback().bridge.answerInline(id, head)
}
