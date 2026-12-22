package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The door: a request is let through only for the authority bound, from no other origin, with the token, to /mcp,
// and at most 2 MiB.
func TestLoopbackDoor(t *testing.T) {
	passed := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(299) })
	door := loopbackDoor(5555, "s3cret", passed)
	type req struct {
		name    string
		host    string
		path    string
		headers map[string][]string
		length  int64
		want    int
	}
	ok := map[string][]string{"Authorization": {"Bearer s3cret"}}
	with := func(extra map[string][]string) map[string][]string {
		h := map[string][]string{"Authorization": {"Bearer s3cret"}}
		for k, v := range extra {
			h[k] = v
		}
		return h
	}
	for _, c := range []req{
		{"the door's own", "127.0.0.1:5555", "/mcp", ok, 0, 299},
		{"localhost is another name", "localhost:5555", "/mcp", ok, 0, 403},
		{"a rebound name", "evil.example:5555", "/mcp", ok, 0, 403},
		{"another port", "127.0.0.1:5556", "/mcp", ok, 0, 403},
		{"no port", "127.0.0.1", "/mcp", ok, 0, 403},
		{"a site's page", "127.0.0.1:5555", "/mcp", with(map[string][]string{"Origin": {"https://evil.example"}}), 0, 403},
		{"an opaque origin", "127.0.0.1:5555", "/mcp", with(map[string][]string{"Origin": {"null"}}), 0, 403},
		{"its own origin", "127.0.0.1:5555", "/mcp", with(map[string][]string{"Origin": {"http://127.0.0.1:5555"}}), 0, 299},
		{"two origins", "127.0.0.1:5555", "/mcp", with(map[string][]string{"Origin": {"http://127.0.0.1:5555", "https://evil.example"}}), 0, 403},
		{"no token", "127.0.0.1:5555", "/mcp", nil, 0, 401},
		{"a wrong token", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"Bearer s3cre7"}}, 0, 401},
		{"a token's start", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"Bearer s3cr"}}, 0, 401},
		{"another scheme", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"Basic s3cret"}}, 0, 401},
		{"the scheme in any case", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"bearer s3cret"}}, 0, 299},
		{"two tokens", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"Bearer s3cret", "Bearer s3cret"}}, 0, 401},
		{"the bare token", "127.0.0.1:5555", "/mcp", map[string][]string{"Authorization": {"s3cret"}}, 0, 401},
		{"another path", "127.0.0.1:5555", "/api/cards", ok, 0, 404},
		{"a path below", "127.0.0.1:5555", "/mcp/x", ok, 0, 404},
		{"2 MiB", "127.0.0.1:5555", "/mcp", ok, 2 << 20, 299},
		{"over 2 MiB", "127.0.0.1:5555", "/mcp", ok, 2<<20 + 1, 413},
	} {
		r := httptest.NewRequest("POST", c.path, nil)
		r.Host = c.host
		r.Header = c.headers
		if r.Header == nil {
			r.Header = http.Header{}
		}
		r.ContentLength = c.length
		w := httptest.NewRecorder()
		door.ServeHTTP(w, r)
		if w.Code != c.want {
			t.Errorf("%s: %d, want %d (%s)", c.name, w.Code, c.want, strings.TrimSpace(w.Body.String()))
		}
		if c.want == 401 && w.Header().Get("WWW-Authenticate") == "" {
			t.Errorf("%s: a 401 without WWW-Authenticate", c.name)
		}
	}
	// no token kept, no one let in
	r := httptest.NewRequest("POST", "/mcp", nil)
	r.Host, r.Header = "127.0.0.1:5555", http.Header{"Authorization": {"Bearer "}}
	w := httptest.NewRecorder()
	loopbackDoor(5555, "", passed).ServeHTTP(w, r)
	if w.Code != 401 {
		t.Errorf("an empty token let in: %d", w.Code)
	}
}

// piece is a part of a fake page's answer: bytes, or how it ends.
type piece struct {
	data []byte
	err  error
}

// fakePage is the page as the bridge meets it: its inbox, open until it goes away, and its answers.
type fakePage struct {
	t      *testing.T
	b      *loopbackBridge
	inbox  chan LoopbackMessage
	ctx    context.Context
	leave  context.CancelFunc
	closed chan struct{}
}

func openPage(t *testing.T, b *loopbackBridge) *fakePage {
	ctx, leave := context.WithCancel(context.Background())
	p := &fakePage{t: t, b: b, inbox: make(chan LoopbackMessage, 256), ctx: ctx, leave: leave, closed: make(chan struct{})}
	go func() {
		b.serve(ctx, func(m LoopbackMessage) error { p.inbox <- m; return nil })
		close(p.closed)
	}()
	t.Cleanup(leave)
	waitFor(t, "the page's inbox", func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return len(b.inboxes) > 0
	})
	return p
}

// gone: the page went away (a reload, its window closed), and the bridge knows.
func (p *fakePage) gone() {
	p.leave()
	<-p.closed
}

func (p *fakePage) next(kind LoopbackKind) LoopbackMessage {
	p.t.Helper()
	select {
	case m := <-p.inbox:
		if m.Kind != kind {
			p.t.Fatalf("the page was told %s %s, want %s", m.Kind, m.ID, kind)
		}
		return m
	case <-time.After(5 * time.Second):
		p.t.Fatalf("the page was told nothing, want %s", kind)
	}
	return LoopbackMessage{}
}

// answer answers id with head and whatever pieces sends, on a goroutine as the page's call is; the result is the
// answer's own (what the page's promise settles with). A page that goes away ends its answer as MyGo's Source does.
func (p *fakePage) answer(id string, head LoopbackHead, pieces <-chan piece) <-chan error {
	result := make(chan error, 1)
	stopped := make(chan struct{})
	var once sync.Once
	go func() {
		result <- p.b.answer(id, head, func() ([]byte, error) {
			select {
			case pc, ok := <-pieces:
				if !ok {
					return nil, io.EOF
				}
				return pc.data, pc.err
			case <-stopped:
				return nil, errors.New("mygo: source closed")
			case <-p.ctx.Done():
				return nil, p.ctx.Err()
			}
		}, func() { once.Do(func() { close(stopped) }) })
	}()
	return result
}

// answerInline delivers a single-shot answer without opening a streaming source.
func (p *fakePage) answerInline(id string, head LoopbackHead) error {
	return p.b.answerInline(id, head)
}

func whole(parts ...string) <-chan piece {
	c := make(chan piece, len(parts))
	for _, s := range parts {
		c <- piece{data: []byte(s)}
	}
	close(c)
	return c
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("no %s", what)
		}
	}
}

// listening is a loopback turned on, its settings kept in memory, and the client's request to it.
func listening(t *testing.T) (*loopback, func(method, body string) *http.Request, *loopbackPrefs) {
	t.Helper()
	kept := &loopbackPrefs{}
	l := newLoopback(true, loopbackPrefs{}, func(p loopbackPrefs) error { *kept = p; return nil })
	s, err := l.setEnabled(true)
	if err != nil || !s.Listening || s.Token == "" || s.URL != fmt.Sprintf("http://127.0.0.1:%d/mcp", s.Port) {
		t.Fatalf("turned on: %+v, %v", s, err)
	}
	t.Cleanup(l.stop)
	return l, func(method, body string) *http.Request {
		s := l.state()
		r, _ := http.NewRequest(method, s.URL, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+s.Token)
		return r
	}, kept
}

func readUntil(t *testing.T, r *bufio.Reader, want string) string {
	t.Helper()
	var got strings.Builder
	for !strings.Contains(got.String(), want) {
		b, err := r.ReadByte()
		if err != nil {
			t.Fatalf("read %q then %v, want %q", got.String(), err, want)
		}
		got.WriteByte(b)
	}
	return got.String()
}

// A request reaches the page whole but for the door's headers, and its answer streams back as the page sends it:
// the head and each part go out at once, an event stream's client hears each event before the next is written.
func TestLoopbackStreams(t *testing.T) {
	l, request, _ := listening(t)
	page := openPage(t, l.bridge)
	r := request("POST", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	r.URL.RawQuery = "probe=1"
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("Mcp-Method", "tools/list")
	r.Header.Set("Cookie", "a=b")
	type reply struct {
		res *http.Response
		err error
	}
	replied := make(chan reply, 1)
	go func() {
		res, err := http.DefaultClient.Do(r)
		replied <- reply{res, err}
	}()
	m := page.next(LoopbackRequest)
	headers := map[string]string{}
	for _, h := range m.Headers {
		headers[h[0]] = h[1]
	}
	if m.Method != "POST" || m.Target != "/mcp?probe=1" || m.BodyText != `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` ||
		len(m.Body) != 0 ||
		headers["Mcp-Method"] != "tools/list" || headers["Accept"] != "application/json, text/event-stream" ||
		headers["Authorization"] != "" || headers["Cookie"] != "" || headers["Host"] != "" {
		t.Fatalf("the page got %+v", m)
	}
	parts := make(chan piece)
	answered := page.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{
		{"Content-Type", "text/event-stream"}, {"Set-Cookie", "no=1"}, {"Content-Length", "999"}, {"X-Accel-Buffering", "no"},
	}}, parts)
	rep := <-replied
	if rep.err != nil {
		t.Fatal(rep.err)
	}
	defer rep.res.Body.Close()
	if rep.res.StatusCode != 200 || rep.res.Header.Get("Content-Type") != "text/event-stream" ||
		rep.res.Header.Get("X-Accel-Buffering") != "no" || rep.res.Header.Get("Set-Cookie") != "" {
		t.Fatalf("head %d %v", rep.res.StatusCode, rep.res.Header)
	}
	body := bufio.NewReader(rep.res.Body)
	parts <- piece{data: []byte("data: one\n\n")}
	readUntil(t, body, "data: one\n\n")
	parts <- piece{data: []byte("data: two\n\n")}
	readUntil(t, body, "data: two\n\n")
	close(parts)
	if rest, err := io.ReadAll(body); err != nil || len(rest) != 0 {
		t.Fatalf("the end: %q, %v", rest, err)
	}
	if err := <-answered; err != nil {
		t.Fatalf("the answer ended with %v", err)
	}
}

// A client that leaves cancels its request: the page is told, and its answer stops, whether it was still running
// the request or streaming its answer.
func TestLoopbackClientLeaves(t *testing.T) {
	l, request, _ := listening(t)
	page := openPage(t, l.bridge)
	for _, streaming := range []bool{false, true} {
		ctx, leave := context.WithCancel(context.Background())
		res := make(chan *http.Response, 1)
		go func() {
			r, err := http.DefaultClient.Do(request("POST", "{}").WithContext(ctx))
			if err == nil {
				res <- r
			}
			close(res)
		}()
		m := page.next(LoopbackRequest)
		if !streaming {
			leave()
			if c := page.next(LoopbackCancel); c.ID != m.ID {
				t.Fatalf("cancelled %s, want %s", c.ID, m.ID)
			}
			if err := <-page.answer(m.ID, LoopbackHead{Status: 200}, whole("late")); !errors.Is(err, errLoopbackGone) {
				t.Fatalf("a late answer: %v", err)
			}
			continue
		}
		parts := make(chan piece)
		answered := page.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{{"Content-Type", "text/event-stream"}}}, parts)
		r := <-res
		parts <- piece{data: []byte("data: one\n\n")}
		readUntil(t, bufio.NewReader(r.Body), "data: one")
		leave()
		if c := page.next(LoopbackCancel); c.ID != m.ID {
			t.Fatalf("cancelled %s, want %s", c.ID, m.ID)
		}
		// the answer waits on the page for its next part: it stops all the same
		if err := <-answered; !errors.Is(err, errLoopbackGone) {
			t.Fatalf("the answer of a client gone: %v", err)
		}
		r.Body.Close()
	}
	leaveAll(t, l)
}

// leaveAll: nothing is left in the page's hands.
func leaveAll(t *testing.T, l *loopback) {
	t.Helper()
	waitFor(t, "empty hands", func() bool {
		l.bridge.mu.Lock()
		defer l.bridge.mu.Unlock()
		return len(l.bridge.pending) == 0
	})
}

// A page that gives up on its answer midway, or goes away, cuts the response short: the client reads an error where
// the end would be, never a whole response.
func TestLoopbackPageAborts(t *testing.T) {
	l, request, _ := listening(t)
	for _, how := range []string{"abort", "reload"} {
		page := openPage(t, l.bridge)
		res := make(chan *http.Response, 1)
		go func() {
			r, err := http.DefaultClient.Do(request("POST", "{}"))
			if err != nil {
				t.Error(err)
			}
			res <- r
		}()
		m := page.next(LoopbackRequest)
		parts := make(chan piece, 1)
		answered := page.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{{"Content-Type", "text/event-stream"}}}, parts)
		r := <-res
		body := bufio.NewReader(r.Body)
		parts <- piece{data: []byte("data: half")}
		readUntil(t, body, "data: half")
		if how == "abort" {
			parts <- piece{err: context.Canceled}
		} else {
			page.gone()
		}
		if rest, err := io.ReadAll(body); err == nil {
			t.Fatalf("%s: the client read a whole response, ending %q", how, rest)
		}
		if err := <-answered; err == nil {
			t.Fatalf("%s: the answer ended as whole", how)
		}
		r.Body.Close()
	}
}

// A page reloaded while a request is in its hands, before it answered: the client hears the page went away. A
// request that comes while no page is open waits for the next one, for a while.
func TestLoopbackPageReload(t *testing.T) {
	l, request, _ := listening(t)
	first := openPage(t, l.bridge)
	res := make(chan *http.Response, 2)
	do := func() {
		r, err := http.DefaultClient.Do(request("POST", "{}"))
		if err != nil {
			t.Error(err)
		}
		res <- r
	}
	go do()
	first.next(LoopbackRequest)
	first.gone()
	if r := <-res; r.StatusCode != http.StatusBadGateway {
		t.Fatalf("a page gone before its answer: %d", r.StatusCode)
	}
	go do()
	time.Sleep(50 * time.Millisecond) // the request waits with no page open
	second := openPage(t, l.bridge)
	m := second.next(LoopbackRequest)
	second.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{{"Content-Type", "application/json"}}}, whole(`{"ok":true}`))
	r := <-res
	if b, _ := io.ReadAll(r.Body); r.StatusCode != 200 || string(b) != `{"ok":true}` {
		t.Fatalf("the next page's answer: %d %q", r.StatusCode, b)
	}
	// and with none at all, the client is told to come back
	was := loopbackPageWait
	loopbackPageWait = 50 * time.Millisecond
	t.Cleanup(func() { loopbackPageWait = was })
	second.gone()
	go do()
	if r := <-res; r.StatusCode != http.StatusServiceUnavailable || r.Header.Get("Retry-After") == "" {
		t.Fatalf("no page: %d %v", r.StatusCode, r.Header)
	}
}

// The page runs its requests while it reads and writes the library over /__db, as the server in it does: requests at
// once, answered out of order, each after its own /__db calls. And a request goes through the door to the page while
// another /__db call holds the library's lock: nothing on the way waits for it.
func TestLoopbackBesideTheLibrary(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()
	db := func(sql string) string {
		w := httptest.NewRecorder()
		serveDB(w, httptest.NewRequest("POST", "/__db", strings.NewReader(sql)))
		if w.Code != 200 {
			t.Errorf("/__db %d %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	db(`{"mode":"exec","sql":"create table seen(n integer)"}`)
	l, request, _ := listening(t)
	page := openPage(t, l.bridge)
	const n = 8
	res := make(chan string, n)
	for i := range n {
		go func() {
			r, err := http.DefaultClient.Do(request("POST", fmt.Sprint(i)))
			if err != nil {
				t.Error(err)
				res <- ""
				return
			}
			b, _ := io.ReadAll(r.Body)
			res <- string(b)
		}()
	}
	got := make([]LoopbackMessage, 0, n)
	for range n {
		got = append(got, page.next(LoopbackRequest))
	}
	var answers sync.WaitGroup
	for i := len(got) - 1; i >= 0; i-- { // the last first
		m := got[i]
		answers.Go(func() {
			db(fmt.Sprintf(`{"mode":"run","sql":"insert into seen values (?)","params":[%s]}`, m.BodyText))
			count := db(`{"mode":"rows","sql":"select count(*) from seen"}`)
			<-page.answer(m.ID, LoopbackHead{Status: 200}, whole("request "+m.BodyText+" saw "+count))
		})
	}
	answers.Wait()
	bodies := map[string]bool{}
	for range n {
		bodies[strings.SplitN(<-res, " saw", 2)[0]] = true
	}
	for i := range n {
		if !bodies[fmt.Sprint("request ", i)] {
			t.Errorf("request %d had no answer of its own: %v", i, bodies)
		}
	}
	// a /__db call in progress, holding the library's lock
	dbMu.Lock()
	held := true
	defer func() {
		if held {
			dbMu.Unlock()
		}
	}()
	done := make(chan *http.Response, 1)
	go func() {
		r, err := http.DefaultClient.Do(request("POST", "while"))
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	m := page.next(LoopbackRequest)
	page.answer(m.ID, LoopbackHead{Status: 200}, whole("through"))
	select {
	case r := <-done:
		if b, _ := io.ReadAll(r.Body); string(b) != "through" {
			t.Fatalf("%q", b)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a request waited on the library's lock")
	}
	dbMu.Unlock()
	held = false
}

// Turning the loopback off, moving it to another port, or renewing its token takes the listener down and up again:
// what it carried is cut and the page told; the old port answers no more, the old token opens nothing. The port and
// the token outlive the app's run.
func TestLoopbackRestart(t *testing.T) {
	l, request, kept := listening(t)
	page := openPage(t, l.bridge)
	before := l.state()
	if *kept != (loopbackPrefs{Enabled: true, Port: before.Port, Token: before.Token}) {
		t.Fatalf("kept %+v of %+v", *kept, before)
	}
	res := make(chan *http.Response, 1)
	go func() {
		r, err := http.DefaultClient.Do(request("POST", "{}"))
		if err != nil {
			t.Error(err)
		}
		res <- r
	}()
	m := page.next(LoopbackRequest)
	parts := make(chan piece)
	answered := page.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{{"Content-Type", "text/event-stream"}}}, parts)
	r := <-res
	free := freePort(t)
	moved, err := l.setPort(free)
	if err != nil || moved.Port != free || !moved.Listening || moved.Token != before.Token {
		t.Fatalf("moved: %+v, %v", moved, err)
	}
	if _, err := io.ReadAll(r.Body); err == nil {
		t.Fatal("a stream outlived its listener")
	}
	if c := page.next(LoopbackCancel); c.ID != m.ID {
		t.Fatalf("cancelled %s", c.ID)
	}
	if err := <-answered; !errors.Is(err, errLoopbackGone) {
		t.Fatalf("%v", err)
	}
	if _, err := net.DialTimeout("tcp", loopbackAuthority(before.Port), time.Second); err == nil {
		t.Fatal("the old port still answers")
	}
	ask := func(token string) int {
		r, _ := http.NewRequest("POST", moved.URL, strings.NewReader("{}"))
		r.Close = true // Each request must reach the current listener, even when it reuses the port.
		r.Header.Set("Authorization", "Bearer "+token)
		go func() {
			if m, ok := <-page.inbox; ok {
				page.answer(m.ID, LoopbackHead{Status: 200}, whole("ok"))
			}
		}()
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if code := ask(before.Token); code != 200 {
		t.Fatalf("on the new port: %d", code)
	}
	renewed, err := l.renewToken()
	if err != nil || renewed.Token == before.Token || renewed.Port != free {
		t.Fatalf("renewed %+v, %v", renewed, err)
	}
	if code := ask(before.Token); code != 401 {
		t.Fatalf("the old token: %d", code)
	}
	// the next launch: the same port and token, listening as soon as it starts
	again := newLoopback(true, *kept, func(loopbackPrefs) error { return nil })
	l.stop()
	again.start()
	t.Cleanup(again.stop)
	if s := again.state(); !s.Listening || s.Port != free || s.Token != renewed.Token {
		t.Fatalf("relaunched: %+v", s)
	}
	off, err := again.setEnabled(false)
	if err != nil || off.Listening || off.Token != renewed.Token {
		t.Fatalf("off: %+v, %v", off, err)
	}
	if _, err := net.DialTimeout("tcp", loopbackAuthority(free), time.Second); err == nil {
		t.Fatal("a loopback turned off still answers")
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

// A port taken by another program: the first turning on finds a free one and keeps it; a port the player chose is
// theirs, and the settings say it is taken. A body past 2 MiB with no length said ahead is stopped as it is read.
func TestLoopbackPorts(t *testing.T) {
	taken, err := net.Listen("tcp4", loopbackAuthority(loopbackDefaultPort))
	if err == nil {
		defer taken.Close()
	} // else another program has it already: the case all the same
	l, request, kept := listening(t)
	if s := l.state(); s.Port == loopbackDefaultPort || kept.Port != s.Port {
		t.Fatalf("with the default port taken: %+v, kept %+v", s, *kept)
	}
	busy, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := busy.Addr().(*net.TCPAddr).Port
	s, err := l.setPort(port)
	if err != nil || s.Listening || s.Problem != LoopbackPortBusy || s.Port != port || kept.Port != port {
		t.Fatalf("a chosen port taken: %+v, %v", s, err)
	}
	if _, err := l.setPort(80); err == nil {
		t.Fatal("a system port taken")
	}
	s, _ = l.setPort(0)
	if !s.Listening || s.Port == 0 || s.Port == port || kept.Port != s.Port {
		t.Fatalf("a free port: %+v", s)
	}
	page := openPage(t, l.bridge)
	r := request("POST", "")
	r.Body = io.NopCloser(strings.NewReader(strings.Repeat("x", 2<<20+1)))
	r.ContentLength = -1
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("a body past 2 MiB: %d", res.StatusCode)
	}
	select {
	case m := <-page.inbox:
		t.Fatalf("the page was handed %+v", m)
	default:
	}
}

// A phone has no loopback: nothing to turn on, nothing listens.
func TestLoopbackUnavailable(t *testing.T) {
	l := newLoopback(false, loopbackPrefs{Enabled: true, Port: 1234, Token: "t"}, func(loopbackPrefs) error { return nil })
	l.start()
	if s := l.state(); s != (LoopbackState{}) {
		t.Fatalf("a phone's state: %+v", s)
	}
	if _, err := l.setEnabled(true); err == nil {
		t.Fatal("a phone's loopback turned on")
	}
	// a setting that cannot be kept changes nothing
	k := newLoopback(true, loopbackPrefs{}, func(loopbackPrefs) error { return errors.New("disk full") })
	if s, err := k.setEnabled(true); err == nil || s.Enabled || s.Listening {
		t.Fatalf("unsaved: %+v, %v", s, err)
	}
}

// UTF-8 requests cross as BodyText, invalid UTF-8 bytes fall back to binary Body, and non-streaming answers can
// return inline (BodyText, binary Body, or empty 202) without opening a streaming source or taking dbMu.
func TestLoopbackTextAndInlineFastPath(t *testing.T) {
	l, request, _ := listening(t)
	page := openPage(t, l.bridge)

	// 1. UTF-8 JSON request -> BodyText; inline UTF-8 JSON answer
	done := make(chan *http.Response, 1)
	go func() {
		r, err := http.DefaultClient.Do(request("POST", `{"hello":"世界"}`))
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	m := page.next(LoopbackRequest)
	if m.BodyText != `{"hello":"世界"}` || len(m.Body) != 0 {
		t.Fatalf("utf-8 request: BodyText=%q Body=%x", m.BodyText, m.Body)
	}
	if err := page.answerInline(m.ID, LoopbackHead{
		Status:   200,
		Headers:  [][2]string{{"Content-Type", "application/json"}},
		BodyText: `{"ok":"你好"}`,
	}); err != nil {
		t.Fatal(err)
	}
	res := <-done
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(body) != `{"ok":"你好"}` || res.Header.Get("Content-Length") != fmt.Sprint(len(`{"ok":"你好"}`)) {
		t.Fatalf("inline text: %d %q cl=%s", res.StatusCode, body, res.Header.Get("Content-Length"))
	}

	// 2. Non-UTF-8 binary request -> Body fallback; inline binary answer
	rawBin := []byte{0xff, 0xfe, 0x00, 0x80}
	go func() {
		s := l.state()
		req, _ := http.NewRequest("POST", s.URL, strings.NewReader(string(rawBin)))
		req.Header.Set("Authorization", "Bearer "+s.Token)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	m = page.next(LoopbackRequest)
	if m.BodyText != "" || string(m.Body) != string(rawBin) {
		t.Fatalf("binary request: BodyText=%q Body=%x", m.BodyText, m.Body)
	}
	replyBin := []byte{0x89, 0x50, 0x4e, 0x47, 0xff}
	if err := page.answerInline(m.ID, LoopbackHead{
		Status:  200,
		Headers: [][2]string{{"Content-Type", "application/octet-stream"}},
		Body:    replyBin,
	}); err != nil {
		t.Fatal(err)
	}
	res = <-done
	body, _ = io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(body) != string(replyBin) {
		t.Fatalf("inline binary: %d %x", res.StatusCode, body)
	}

	// 3. Empty inline 202 response
	go func() {
		r, err := http.DefaultClient.Do(request("POST", "{}"))
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	m = page.next(LoopbackRequest)
	if err := page.answerInline(m.ID, LoopbackHead{Status: 202}); err != nil {
		t.Fatal(err)
	}
	res = <-done
	body, _ = io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 202 || len(body) != 0 {
		t.Fatalf("inline 202: %d %q", res.StatusCode, body)
	}

	// 4. Late inline answer after client left returns errLoopbackGone
	ctx, leave := context.WithCancel(context.Background())
	go func() { _, _ = http.DefaultClient.Do(request("POST", "{}").WithContext(ctx)) }()
	m = page.next(LoopbackRequest)
	leave()
	if c := page.next(LoopbackCancel); c.ID != m.ID {
		t.Fatalf("cancelled %s, want %s", c.ID, m.ID)
	}
	leaveAll(t, l)
	if err := page.answerInline(m.ID, LoopbackHead{Status: 200, BodyText: "late"}); !errors.Is(err, errLoopbackGone) {
		t.Fatalf("late inline answer: %v", err)
	}

	// 5. Inline answer succeeds while dbMu is held (deadlock-free invariant)
	dbMu.Lock()
	defer dbMu.Unlock()
	go func() {
		r, err := http.DefaultClient.Do(request("POST", "inline-under-lock"))
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	m = page.next(LoopbackRequest)
	if err := page.answerInline(m.ID, LoopbackHead{Status: 200, BodyText: "ok-under-lock"}); err != nil {
		t.Fatal(err)
	}
	select {
	case res = <-done:
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if string(b) != "ok-under-lock" {
			t.Fatalf("under dbMu: %q", b)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("inline request waited on dbMu")
	}
}

// Buffered streaming chunks (capacity 16) are drained completely even when io.EOF arrives immediately after them.
func TestLoopbackBufferedChunksDrained(t *testing.T) {
	l, request, _ := listening(t)
	page := openPage(t, l.bridge)
	parts := make([]string, 12)
	for i := range parts {
		parts[i] = fmt.Sprintf("chunk-%02d|", i)
	}
	want := strings.Join(parts, "")
	for range 8 {
		done := make(chan string, 1)
		go func() {
			r, err := http.DefaultClient.Do(request("POST", "{}"))
			if err != nil {
				t.Error(err)
				done <- ""
				return
			}
			b, _ := io.ReadAll(r.Body)
			r.Body.Close()
			done <- string(b)
		}()
		m := page.next(LoopbackRequest)
		if err := <-page.answer(m.ID, LoopbackHead{Status: 200, Headers: [][2]string{{"Content-Type", "text/plain"}}}, whole(parts...)); err != nil {
			t.Fatal(err)
		}
		if got := <-done; got != want {
			t.Fatalf("drained %q, want %q", got, want)
		}
	}
}
