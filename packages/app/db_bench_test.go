package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func seedSyntheticStoryDB(tb testing.TB, nodeCount int) {
	tb.Helper()
	tb.Setenv("TAVERN_DB", filepath.Join(tb.TempDir(), "tavern.db"))
	openDB()
	tb.Cleanup(closeDB)

	call := func(body string) {
		tb.Helper()
		w := httptest.NewRecorder()
		serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			tb.Fatalf("seed failed (%d): %s", w.Code, w.Body.String())
		}
	}

	call(`{"mode":"exec","sql":"pragma journal_mode = wal; create table node (story text not null, id integer not null, json text not null, primary key (story, id)); create table network (id integer primary key, json text not null); insert into network (id, json) values (1, '\"http://127.0.0.1:7890\"');"}`)

	padding := strings.Repeat("The lantern flickers across the courtyard stones. ", 40) // ~2 KB per node
	payload, err := json.Marshal(map[string]any{
		"role":    "assistant",
		"content": padding,
		"meta":    map[string]any{"branch": "main", "tokens": 512},
	})
	if err != nil {
		tb.Fatal(err)
	}
	nodeJSON := string(payload)

	call(`{"mode":"exec","sql":"begin immediate"}`)
	dbMu.Lock()
	stmt, err := dbConn.PrepareContext(context.Background(), "insert into node (story, id, json) values (?, ?, ?)")
	if err != nil {
		dbMu.Unlock()
		tb.Fatal(err)
	}
	for i := 0; i < nodeCount; i++ {
		if _, err := stmt.ExecContext(context.Background(), "story-1", i, nodeJSON); err != nil {
			stmt.Close()
			dbMu.Unlock()
			tb.Fatal(err)
		}
	}
	stmt.Close()
	dbMu.Unlock()
	call(`{"mode":"exec","sql":"commit"}`)
}

type discardResponseWriter struct {
	header http.Header
	status int
}

func newDiscardResponseWriter() *discardResponseWriter {
	return &discardResponseWriter{header: make(http.Header)}
}

func (w *discardResponseWriter) Header() http.Header         { return w.header }
func (w *discardResponseWriter) WriteHeader(code int)        { w.status = code }
func (w *discardResponseWriter) Write(p []byte) (int, error) { return len(p), nil }

type lockCheckingWriter struct {
	t      *testing.T
	header http.Header
	code   int
	buf    bytes.Buffer
}

func newLockCheckingWriter(t *testing.T) *lockCheckingWriter {
	return &lockCheckingWriter{t: t, header: make(http.Header), code: http.StatusOK}
}

func (w *lockCheckingWriter) assertUnlocked(op string) {
	w.t.Helper()
	if !dbMu.TryLock() {
		w.t.Fatalf("dbMu was still held during %s", op)
	}
	dbMu.Unlock()
}

func (w *lockCheckingWriter) Header() http.Header { return w.header }
func (w *lockCheckingWriter) WriteHeader(code int) {
	w.assertUnlocked("WriteHeader")
	w.code = code
}
func (w *lockCheckingWriter) Write(p []byte) (int, error) {
	w.assertUnlocked("Write")
	return w.buf.Write(p)
}

func TestReadDefaultProxyConcurrency(t *testing.T) {
	seedSyntheticStoryDB(t, 5000)
	reqBody := []byte(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select json from node where story = ? order by id","params":["story-1"]}]}`)

	// Warm up two pooled readDB connections so we measure lock/WAL concurrency rather than cold sqlite3_open.
	c1, err := readDB.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	c2, err := readDB.Conn(context.Background())
	if err != nil {
		c1.Close()
		t.Fatal(err)
	}
	c1.Close()
	c2.Close()

	var wg sync.WaitGroup
	errCh := make(chan error, 4)
	done := make(chan struct{})

	wg.Add(1)
	go func() {
		defer wg.Done()
		w := newDiscardResponseWriter()
		serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", bytes.NewReader(reqBody)))
		if w.status != 0 && w.status != http.StatusOK {
			errCh <- fmt.Errorf("serveDB failed with status %d", w.status)
		}
	}()

	go func() {
		wg.Wait()
		close(done)
	}()

	// Poll readDefaultProxy concurrently while the 5,000-node read-batch is in flight.
	time.Sleep(time.Millisecond)
	var minWait = time.Hour
	var totalWait time.Duration
	samples := 0
	for {
		t0 := time.Now()
		got := readDefaultProxy()
		elapsed := time.Since(t0)
		if got != "http://127.0.0.1:7890" {
			t.Fatalf("readDefaultProxy() = %q, want http://127.0.0.1:7890", got)
		}
		if elapsed < minWait {
			minWait = elapsed
		}
		totalWait += elapsed
		samples++
		select {
		case <-done:
			goto finished
		default:
			if samples >= 10 {
				<-done
				goto finished
			}
			time.Sleep(time.Millisecond)
		}
	}

finished:
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	avgWait := totalWait / time.Duration(samples)
	if avgWait >= 5*time.Millisecond {
		t.Fatalf("readDefaultProxy avg took %v (min %v, samples %d) during concurrent 5,000-node serveDB (want < 5ms)", avgWait, minWait, samples)
	}
}

func TestServeDBAndResetReleaseLockBeforeEncode(t *testing.T) {
	spacedDir := filepath.Join(t.TempDir(), "dir with spaces")
	if err := os.MkdirAll(spacedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TAVERN_DB", filepath.Join(spacedDir, "tavern.db"))
	openDB()
	defer closeDB()

	cases := []struct {
		name   string
		body   string
		status int
	}{
		{"exec", `{"mode":"exec","sql":"pragma journal_mode = wal; create table t(id integer primary key, v text)"}`, http.StatusOK},
		{"run", `{"mode":"run","sql":"insert into t values (?, ?)","params":[1,"a"]}`, http.StatusOK},
		{"rows", `{"mode":"rows","sql":"select id, v from t"}`, http.StatusOK},
		{"read-batch-single", `{"mode":"read-batch","steps":[{"mode":"rows","sql":"select id, v from t"}]}`, http.StatusOK},
		{"read-batch-multi", `{"mode":"read-batch","steps":[{"mode":"rows","sql":"select count(*) from t"},{"mode":"rows","sql":"select v from t"}]}`, http.StatusOK},
		{"batch", `{"mode":"batch","steps":[{"mode":"run","sql":"insert into t values (?, ?)","params":[2,"b"]}]}`, http.StatusOK},
		{"bad-json", `{not json`, http.StatusBadRequest},
		{"bad-mode", `{"mode":"bogus","sql":"select 1"}`, http.StatusBadRequest},
		{"sql-error", `{"mode":"rows","sql":"select * from missing_table"}`, http.StatusUnprocessableEntity},
		{"required-row", `{"mode":"read-batch","steps":[{"mode":"rows","sql":"select 1 from t where id = 999","required":"missing"}]}`, http.StatusUnprocessableEntity},
	}
	for _, tc := range cases {
		t.Run("serveDB/"+tc.name, func(t *testing.T) {
			w := newLockCheckingWriter(t)
			serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(tc.body)))
			if w.code != tc.status {
				t.Fatalf("status = %d, want %d: %s", w.code, tc.status, w.buf.String())
			}
		})
	}

	t.Run("serveDBReset/POST", func(t *testing.T) {
		w := newLockCheckingWriter(t)
		serveDBReset(w, httptest.NewRequest(http.MethodPost, "/__db/reset", nil))
		if w.code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.code, w.buf.String())
		}
	})

	t.Run("serveDBReset/GET", func(t *testing.T) {
		w := newLockCheckingWriter(t)
		serveDBReset(w, httptest.NewRequest(http.MethodGet, "/__db/reset", nil))
		if w.code != http.StatusMethodNotAllowed {
			t.Fatalf("status = %d, want 405: %s", w.code, w.buf.String())
		}
	})

	// After reset, both dbConn and readDB are reopened and usable.
	w := newLockCheckingWriter(t)
	serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"pragma user_version"}]}`)))
	if w.code != http.StatusOK || !strings.Contains(w.buf.String(), `[[0]]`) {
		t.Fatalf("post-reset read-batch failed: %d %s", w.code, w.buf.String())
	}

	// Closed DB error path also releases lock before encoding.
	closeDB()
	wClosed := newLockCheckingWriter(t)
	serveDB(wClosed, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select 1"}]}`)))
	if wClosed.code != http.StatusServiceUnavailable {
		t.Fatalf("closed status = %d, want 503: %s", wClosed.code, wClosed.buf.String())
	}
}

func TestReadBatchExplicitTransactionFallback(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()

	call := func(body string, wantStatus int) string {
		t.Helper()
		w := httptest.NewRecorder()
		serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(body)))
		if w.Code != wantStatus {
			t.Fatalf("status %d (want %d): %s", w.Code, wantStatus, w.Body.String())
		}
		return w.Body.String()
	}

	call(`{"mode":"exec","sql":"pragma journal_mode = wal; create table items(id integer primary key); insert into items values (1);"}`, http.StatusOK)

	// Start an explicit transaction on dbConn.
	call(`{"mode":"exec","sql":"begin immediate"}`, http.StatusOK)
	call(`{"mode":"run","sql":"insert into items values (2)"}`, http.StatusOK)

	// read-batch must fall back to dbConn and see uncommitted row 2.
	got := call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select id from items order by id"}]}`, http.StatusOK)
	if !strings.Contains(got, `[[1],[2]]`) {
		t.Fatalf("expected uncommitted row in read-batch during explicit tx, got %s", got)
	}

	// Creating a trigger inside the explicit transaction must not clear dbExplicitTx.
	call(`{"mode":"exec","sql":"create table audit(id integer); create trigger items_ai after insert on items begin insert into audit values (new.id); end;"}`, http.StatusOK)
	call(`{"mode":"run","sql":"insert into items values (3)"}`, http.StatusOK)
	got = call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select id from items order by id"}]}`, http.StatusOK)
	if !strings.Contains(got, `[[1],[2],[3]]`) {
		t.Fatalf("expected explicit tx to remain active after trigger DDL, got %s", got)
	}

	// Multi-statement pragma + commit (as used by sqlite-schema.ts) clears dbExplicitTx.
	call(`{"mode":"exec","sql":"pragma user_version = 54; commit"}`, http.StatusOK)
	dbMu.RLock()
	inTx := dbExplicitTx
	dbMu.RUnlock()
	if inTx {
		t.Fatal("expected dbExplicitTx to be false after multi-statement commit")
	}

	// Subsequent read-batch routes to readDB and sees committed rows.
	got = call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select id from items order by id"},{"mode":"rows","sql":"select id from audit order by id"}]}`, http.StatusOK)
	if !strings.Contains(got, `[[1],[2],[3]]`) || !strings.Contains(got, `[[3]]`) {
		t.Fatalf("unexpected post-commit read-batch: %s", got)
	}

	// Rollback also clears dbExplicitTx.
	call(`{"mode":"exec","sql":"begin immediate"}`, http.StatusOK)
	call(`{"mode":"run","sql":"insert into items values (4)"}`, http.StatusOK)
	call(`{"mode":"exec","sql":"rollback"}`, http.StatusOK)
	dbMu.RLock()
	inTx = dbExplicitTx
	dbMu.RUnlock()
	if inTx {
		t.Fatal("expected dbExplicitTx to be false after rollback")
	}
	got = call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select id from items order by id"}]}`, http.StatusOK)
	if !strings.Contains(got, `[[1],[2],[3]]`) {
		t.Fatalf("unexpected post-rollback read-batch: %s", got)
	}
}

func TestReadDBQueryOnlyAndProxyValues(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()

	call := func(body string, wantStatus int) string {
		t.Helper()
		w := httptest.NewRecorder()
		serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", strings.NewReader(body)))
		if w.Code != wantStatus {
			t.Fatalf("status %d (want %d): %s", w.Code, wantStatus, w.Body.String())
		}
		return w.Body.String()
	}

	call(`{"mode":"exec","sql":"pragma journal_mode = wal; create table network (id integer primary key, json text not null);"}`, http.StatusOK)

	// Attempting a write inside read-batch fails because readDB has query_only=on.
	errBody := call(`{"mode":"read-batch","steps":[{"mode":"run","sql":"insert into network values (1, '\"direct\"')"}]}`, http.StatusUnprocessableEntity)
	if !strings.Contains(strings.ToLower(errBody), "readonly") {
		t.Fatalf("expected readonly error on readDB write, got %s", errBody)
	}

	// Verify readDefaultProxy values.
	if got := readDefaultProxy(); got != "" {
		t.Fatalf("empty network table: got %q, want empty", got)
	}
	for _, tc := range []struct {
		jsonVal string
		want    string
	}{
		{`false`, "direct"},
		{`true`, ""},
		{`null`, ""},
		{`""`, ""},
		{`"system"`, ""},
		{`"http://proxy.local:8080"`, "http://proxy.local:8080"},
	} {
		call(fmt.Sprintf(`{"mode":"run","sql":"insert or replace into network (id, json) values (1, ?)","params":[%q]}`, tc.jsonVal), http.StatusOK)
		if got := readDefaultProxy(); got != tc.want {
			t.Errorf("network json %s: readDefaultProxy() = %q, want %q", tc.jsonVal, got, tc.want)
		}
	}

	closeDB()
	if got := readDefaultProxy(); got != "" {
		t.Fatalf("closed db: got %q, want empty", got)
	}
}

func TestUpdateExplicitTx(t *testing.T) {
	cases := []struct {
		name    string
		sql     string
		initial bool
		want    bool
	}{
		{"begin", "begin immediate", false, true},
		{"begin-deferred", "BEGIN DEFERRED;", false, true},
		{"commit", "commit", true, false},
		{"end-tx", "END TRANSACTION", true, false},
		{"multi-stmt-commit", "pragma user_version = 49; commit", true, false},
		{"rollback", "rollback", true, false},
		{"rollback-to-savepoint", "rollback to savepoint sp1", true, true},
		{"rollback-to-short", "rollback to sp1", true, true},
		{"comment-ignored", "-- commit\n/* rollback */ select 1", true, true},
		{"string-ignored", "insert into t values ('commit; rollback; begin')", true, true},
		{"trigger-inside-tx", "create trigger tr after insert on t begin insert into a values (1); end;", true, true},
		{"temp-trigger-inside-tx", "create temp trigger tr after delete on t begin delete from a; end;", true, true},
		{"begin-then-commit", "begin; insert into t values (1); commit;", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := updateExplicitTx(tc.sql, tc.initial); got != tc.want {
				t.Fatalf("updateExplicitTx(%q, %v) = %v, want %v", tc.sql, tc.initial, got, tc.want)
			}
		})
	}
}

func BenchmarkServeDBLockBreakdown(b *testing.B) {
	for _, count := range []int{500, 1000, 5000} {
		b.Run(fmt.Sprintf("nodes=%d", count), func(b *testing.B) {
			seedSyntheticStoryDB(b, count)
			reqBody := []byte(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select json from node where story = ? order by id","params":["story-1"]}]}`)

			b.Run("Query", func(b *testing.B) {
				var c dbCall
				dec := json.NewDecoder(bytes.NewReader(reqBody))
				dec.UseNumber()
				if err := dec.Decode(&c); err != nil {
					b.Fatal(err)
				}
				ctx := context.Background()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					_, err, closed := execDBCall(ctx, c)
					if closed || err != nil {
						b.Fatalf("execDBCall failed: closed=%v err=%v", closed, err)
					}
				}
			})

			b.Run("Encode", func(b *testing.B) {
				var c dbCall
				dec := json.NewDecoder(bytes.NewReader(reqBody))
				dec.UseNumber()
				if err := dec.Decode(&c); err != nil {
					b.Fatal(err)
				}
				payload, err, closed := execDBCall(context.Background(), c)
				if closed || err != nil {
					b.Fatalf("execDBCall failed: closed=%v err=%v", closed, err)
				}
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					if err := json.NewEncoder(io.Discard).Encode(payload); err != nil {
						b.Fatal(err)
					}
				}
			})

			b.Run("ServeDB", func(b *testing.B) {
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					w := newDiscardResponseWriter()
					serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", bytes.NewReader(reqBody)))
					if w.status != 0 && w.status != http.StatusOK {
						b.Fatalf("unexpected status %d", w.status)
					}
				}
			})

			b.Run("LockHoldVsProxy", func(b *testing.B) {
				var totalProxyWait time.Duration
				var totalServe time.Duration
				var totalLockWait time.Duration
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					done := make(chan struct{})
					var proxyWait time.Duration
					var lockWait time.Duration
					go func() {
						defer close(done)
						// Wait briefly so serveDB has acquired dbMu.
						time.Sleep(time.Millisecond)
						t0 := time.Now()
						if got := readDefaultProxy(); got != "http://127.0.0.1:7890" {
							b.Errorf("unexpected proxy %q", got)
						}
						proxyWait = time.Since(t0)

						t1 := time.Now()
						dbMu.Lock()
						dbMu.Unlock()
						lockWait = time.Since(t1)
					}()

					t0 := time.Now()
					w := newDiscardResponseWriter()
					serveDB(w, httptest.NewRequest(http.MethodPost, "/__db", bytes.NewReader(reqBody)))
					totalServe += time.Since(t0)
					<-done
					totalProxyWait += proxyWait
					totalLockWait += lockWait
				}
				b.ReportMetric(float64(totalServe.Microseconds())/float64(b.N)/1000.0, "serve_ms/op")
				b.ReportMetric(float64(totalProxyWait.Microseconds())/float64(b.N)/1000.0, "proxy_wait_ms/op")
				b.ReportMetric(float64(totalLockWait.Microseconds())/float64(b.N)/1000.0, "write_lock_wait_ms/op")
			})
		})
	}
}
