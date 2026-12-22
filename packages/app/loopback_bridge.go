// The desktop loopback's way into the page (loopback.go is its door). The server runs in the page's JavaScript and
// reaches the library by synchronous requests to /__db (db.go), each holding dbMu while it runs: a goroutine that
// waited on the page while holding that lock would wait on a page that waits on it. So nothing here touches dbMu.
// An outside request goes to the page as a message on its inbox, a channel the page opened once (Host.ServeLoopback),
// and the goroutine waits on its own channels for the answer; the page runs the request through its server's own
// handler and answers by a call of its own (Host.AnswerLoopback), whose body it streams as the handler produces it.
// Each side tells the other when it gives up: the client leaving is a cancel message to the page, the page aborting
// its answer or going away ends the response without its proper end, so the client cannot take half a stream for a
// whole one (MCP 2026-07-28: closing a request's response stream cancels that request).
package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/textproto"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// LoopbackKind tells what a message of the page's inbox is.
type LoopbackKind string

const (
	// LoopbackRequest is an outside request for the page to run.
	LoopbackRequest LoopbackKind = "request"
	// LoopbackCancel is the client of a request gone: the page stops running it.
	LoopbackCancel LoopbackKind = "cancel"
)

// LoopbackMessage is what Go hands the page on its inbox: a request, already let in at the door, or the cancel of one.
type LoopbackMessage struct {
	Kind LoopbackKind `json:"kind"`
	ID   string       `json:"id"`
	// Method, Target (the path and the query), Headers, BodyText (UTF-8 fast-path) and Body (binary fallback) are a request's.
	Method   string      `json:"method,omitempty"`
	Target   string      `json:"target,omitempty"`
	Headers  [][2]string `json:"headers,omitempty"`
	BodyText string      `json:"bodyText,omitempty"`
	Body     []byte      `json:"body,omitempty"`
}

// LoopbackHead is the status and the headers of the page's answer, ahead of its body.
// Single-shot non-streaming answers carry their whole body inline (BodyText for UTF-8 text, Body for binary) so no
// streaming source needs to be opened.
type LoopbackHead struct {
	Status   int         `json:"status"`
	Headers  [][2]string `json:"headers"`
	Inline   bool        `json:"inline,omitempty"`
	BodyText string      `json:"bodyText,omitempty"`
	Body     []byte      `json:"body,omitempty"`
}

func isEventStream(contentType string) bool {
	media, _, _ := strings.Cut(contentType, ";")
	return strings.EqualFold(strings.TrimSpace(media), "text/event-stream")
}

// loopbackPageWait is how long a request waits for a page to run it: the page opens its inbox once its server is up,
// a few seconds after a launch or a reload.
var loopbackPageWait = 15 * time.Second

// loopbackMaxExchanges is how many requests may be in the page's hands at once.
const loopbackMaxExchanges = 64

// errLoopbackGone answers a page whose answer nobody waits for any more: the client left, or never was.
var errLoopbackGone = errors.New("the request this answers is gone")

// Headers that are the door's or the connection's, never the page's or the client's to pass on (RFC 9110 7.6.1).
var loopbackDropped = map[string]bool{
	"Authorization": true, "Proxy-Authorization": true, "Cookie": true, "Set-Cookie": true, "Host": true,
	"Origin": true, "Referer": true, "Connection": true, "Keep-Alive": true, "Proxy-Connection": true, "Te": true,
	"Trailer": true, "Transfer-Encoding": true, "Upgrade": true, "Content-Length": true, "Expect": true,
}

func loopbackHeaders(h http.Header) [][2]string {
	out := make([][2]string, 0, len(h))
	for name, values := range h {
		if loopbackDropped[textproto.CanonicalMIMEHeaderKey(name)] {
			continue
		}
		for _, v := range values {
			out = append(out, [2]string{name, v})
		}
	}
	return out
}

// loopbackInbox is a page's inbox: how its requests reach it, and when it went away.
type loopbackInbox struct {
	send func(LoopbackMessage) error
	done chan struct{}
}

// loopbackExchange is one request in the page's hands.
type loopbackExchange struct {
	inbox *loopbackInbox
	// heads takes the page's head, end how its answer ended (nil: whole), chunks its body; each from the answer's call.
	heads  chan LoopbackHead
	end    chan error
	chunks chan []byte
	// gone is closed once the response is over, whichever way: an answer still running stops.
	gone     chan struct{}
	answered bool
}

type loopbackBridge struct {
	mu      sync.Mutex
	inboxes []*loopbackInbox // the live pages', the newest last: it takes new requests
	arrived chan struct{}    // closed when an inbox opens, for requests waiting on one
	pending map[string]*loopbackExchange
	seq     uint64
}

func newLoopbackBridge() *loopbackBridge {
	return &loopbackBridge{arrived: make(chan struct{}), pending: map[string]*loopbackExchange{}}
}

// serve is a page's inbox, open until ctx ends (the page navigated away, its window closed): requests reach the page
// through send meanwhile. Requests in its hands when it ends are answered as failed.
func (b *loopbackBridge) serve(ctx context.Context, send func(LoopbackMessage) error) {
	in := &loopbackInbox{send: send, done: make(chan struct{})}
	b.mu.Lock()
	b.inboxes = append(b.inboxes, in)
	close(b.arrived)
	b.arrived = make(chan struct{})
	b.mu.Unlock()
	<-ctx.Done()
	b.mu.Lock()
	for i, live := range b.inboxes {
		if live == in {
			b.inboxes = append(b.inboxes[:i], b.inboxes[i+1:]...)
			break
		}
	}
	b.mu.Unlock()
	close(in.done)
}

// inbox is the newest live page's, waiting for one to open for as long as loopbackPageWait and the client allow.
func (b *loopbackBridge) inbox(ctx context.Context) *loopbackInbox {
	timer := time.NewTimer(loopbackPageWait)
	defer timer.Stop()
	for {
		b.mu.Lock()
		if n := len(b.inboxes); n > 0 {
			in := b.inboxes[n-1]
			b.mu.Unlock()
			return in
		}
		arrived := b.arrived
		b.mu.Unlock()
		select {
		case <-arrived:
		case <-timer.C:
			return nil
		case <-ctx.Done():
			return nil
		}
	}
}

// exchange hands a request the door let in (body read whole) to the page, and writes its answer as it streams.
func (b *loopbackBridge) exchange(w http.ResponseWriter, r *http.Request, body []byte) {
	ctx := r.Context()
	in := b.inbox(ctx)
	if in == nil {
		if ctx.Err() == nil {
			w.Header().Set("Retry-After", "2")
			http.Error(w, "Effect Tavern's window is not open to answer.", http.StatusServiceUnavailable)
		}
		return
	}
	ex := &loopbackExchange{
		inbox:  in,
		heads:  make(chan LoopbackHead, 1),
		end:    make(chan error, 1),
		chunks: make(chan []byte, 16),
		gone:   make(chan struct{}),
	}
	b.mu.Lock()
	if len(b.pending) >= loopbackMaxExchanges {
		b.mu.Unlock()
		w.Header().Set("Retry-After", "2")
		http.Error(w, "Too many requests at once.", http.StatusServiceUnavailable)
		return
	}
	b.seq++
	id := strconv.FormatUint(b.seq, 10)
	b.pending[id] = ex
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
		close(ex.gone)
	}()
	// The client left: the page is told, on a goroutine of its own since the inbox may make it wait, after the
	// request it cancels.
	cancel := func() {
		go func() { _ = in.send(LoopbackMessage{Kind: LoopbackCancel, ID: id}) }()
	}
	target := r.URL.EscapedPath()
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	request := LoopbackMessage{Kind: LoopbackRequest, ID: id, Method: r.Method, Target: target, Headers: loopbackHeaders(r.Header)}
	if len(body) > 0 {
		if utf8.Valid(body) {
			request.BodyText = string(body)
		} else {
			request.Body = body
		}
	}
	if err := in.send(request); err != nil {
		http.Error(w, "Effect Tavern's window went away.", http.StatusServiceUnavailable)
		return
	}
	var head LoopbackHead
	select {
	case head = <-ex.heads: // an answer's first word, before any end
	case <-in.done:
		http.Error(w, "Effect Tavern's window went away before answering.", http.StatusBadGateway)
		return
	case <-ctx.Done():
		cancel()
		return
	}
	if head.Status < 200 || head.Status > 999 {
		http.Error(w, "Effect Tavern answered with no status.", http.StatusBadGateway)
		return
	}
	out := w.Header()
	for _, h := range head.Headers {
		if !loopbackDropped[textproto.CanonicalMIMEHeaderKey(h[0])] {
			out.Add(h[0], h[1])
		}
	}
	if head.Inline {
		var payload []byte
		if head.BodyText != "" {
			payload = []byte(head.BodyText)
		} else {
			payload = head.Body
		}
		if len(payload) > 0 {
			out.Set("Content-Length", strconv.Itoa(len(payload)))
		}
		w.WriteHeader(head.Status)
		if len(payload) > 0 {
			_, _ = w.Write(payload)
		}
		return
	}
	streaming := isEventStream(out.Get("Content-Type"))
	w.WriteHeader(head.Status)
	var flush *http.ResponseController
	if streaming {
		flush = http.NewResponseController(w)
		_ = flush.Flush() // the head goes out now: an event stream's client starts listening
	}
	for {
		select {
		case chunk := <-ex.chunks:
			if _, err := w.Write(chunk); err != nil {
				cancel()
				return
			}
			if flush != nil {
				_ = flush.Flush()
			}
		case err := <-ex.end:
			if err != nil {
				panic(http.ErrAbortHandler) // cut short, never ended as if whole
			}
			// Drain any chunks already buffered before io.EOF arrived on ex.end.
			for {
				select {
				case chunk := <-ex.chunks:
					if _, werr := w.Write(chunk); werr != nil {
						cancel()
						return
					}
					if flush != nil {
						_ = flush.Flush()
					}
				default:
					return
				}
			}
		case <-in.done:
			panic(http.ErrAbortHandler)
		case <-ctx.Done():
			cancel()
			return
		}
	}
}

// answerInline delivers a complete non-streaming answer (head + optional inline BodyText/Body) in a single call,
// without opening a streaming source.
func (b *loopbackBridge) answerInline(id string, head LoopbackHead) error {
	b.mu.Lock()
	ex := b.pending[id]
	if ex == nil || ex.answered {
		b.mu.Unlock()
		return errLoopbackGone
	}
	ex.answered = true
	b.mu.Unlock()
	head.Inline = true
	ex.heads <- head // its buffer's one place, never taken before
	return nil
}

// answer is the page's answer to request id: its head, then its body by next until io.EOF (the whole of it) or an
// error (the page gave up on it, or went away: the response is cut short). stop ends a next that waits, once the
// response is over without it.
func (b *loopbackBridge) answer(id string, head LoopbackHead, next func() ([]byte, error), stop func()) error {
	b.mu.Lock()
	ex := b.pending[id]
	if ex == nil || ex.answered {
		b.mu.Unlock()
		return errLoopbackGone
	}
	ex.answered = true
	b.mu.Unlock()
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		select {
		case <-ex.gone:
			stop()
		case <-finished:
		}
	}()
	ex.heads <- head // its buffer's one place, never taken before
	for {
		chunk, err := next()
		if err != nil {
			if err == io.EOF {
				err = nil
			}
			select {
			case <-ex.gone:
				return errLoopbackGone
			default:
				ex.end <- err // its buffer's one place, never taken before
			}
			return err
		}
		select {
		case ex.chunks <- chunk:
		case <-ex.gone:
			return errLoopbackGone
		}
	}
}
