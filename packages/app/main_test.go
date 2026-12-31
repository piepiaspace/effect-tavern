package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newDBRequest(body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "mygo://localhost/__db", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return r
}

func TestDBBatch(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()
	call := func(body string, status int) string {
		t.Helper()
		w := httptest.NewRecorder()
		serveDB(w, newDBRequest(body))
		if w.Code != status {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	body := call(`{"mode":"batch","steps":[{"mode":"exec","sql":"create table probe(n integer unique)"},{"mode":"run","sql":"insert into probe values (?)","params":[12]},{"mode":"rows","sql":"select n,typeof(n) from probe"},{"mode":"run","sql":"insert into probe values(13)"}]}`, 200)
	var reply struct{ Results []json.RawMessage }
	if err := json.Unmarshal([]byte(body), &reply); err != nil || len(reply.Results) != 4 || !strings.Contains(string(reply.Results[2]), `[[12,"integer"]]`) {
		t.Fatal(body)
	}
	call(`{"mode":"batch","steps":[{"mode":"run","sql":"delete from probe where n=13"},{"mode":"run","sql":"insert into probe values(12)"}]}`, 422)
	if failures := call(`{"mode":"batch","steps":[{"mode":"run","sql":"delete from probe where n=12"},{"mode":"rows","sql":"select 1 from probe where n=12","required":"stale asset"}]}`, 422); !strings.Contains(failures, "stale asset") || !strings.Contains(failures, `"code":"required-row"`) {
		t.Fatal(failures)
	}
	if body := call(`{"mode":"rows","sql":"select n from probe order by n"}`, 200); !strings.Contains(body, `[[12],[13]]`) {
		t.Fatal(body)
	}
	// Multi-row scan keeps distinct row slices (hoisted ptrs never alias vals across rows).
	if body := call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select n, n * 10 from probe order by n"}]}`, 200); !strings.Contains(body, `[[12,120],[13,130]]`) {
		t.Fatal(body)
	}
	// Multi-step read-batch uses a deferred read transaction and propagates required-row errors.
	if body := call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select count(*) from probe"},{"mode":"rows","sql":"select n from probe order by n desc"}]}`, 200); !strings.Contains(body, `[[2]]`) || !strings.Contains(body, `[[13],[12]]`) {
		t.Fatal(body)
	}
	if failures := call(`{"mode":"read-batch","steps":[{"mode":"rows","sql":"select 1 from probe where n=999","required":"missing probe"}]}`, 422); !strings.Contains(failures, "missing probe") || !strings.Contains(failures, `"code":"required-row"`) {
		t.Fatal(failures)
	}
	// Scoped GC temp table inside a write batch works cleanly on modernc.org/sqlite.
	call(`{"mode":"batch","steps":[{"mode":"exec","sql":"create temp table if not exists _gc_cand(hash text primary key)"},{"mode":"run","sql":"delete from temp._gc_cand"},{"mode":"run","sql":"insert or ignore into temp._gc_cand(hash) values ('h1')"},{"mode":"rows","sql":"select hash from temp._gc_cand"},{"mode":"run","sql":"delete from temp._gc_cand"}]}`, 200)
}

// What the page's compaction asks (server sqlite-storage.ts `compact`): each pragma run to its end, so every free page
// leaves the file, with a statement prepared before it.
func TestDBCompaction(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tavern.db")
	t.Setenv("TAVERN_DB", path)
	openDB()
	defer closeDB()
	call := func(body string) string {
		t.Helper()
		w := httptest.NewRecorder()
		serveDB(w, newDBRequest(body))
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	size := func() int64 {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	call(`{"mode":"exec","sql":"pragma auto_vacuum=incremental; pragma journal_mode=wal; create table blob(body text)"}`)
	call(`{"mode":"run","sql":"insert into blob select hex(zeroblob(4000)) from (with recursive n(i) as (select 1 union all select i+1 from n where i<500) select i from n)"}`)
	call(`{"mode":"rows","sql":"select count(*) from blob"}`)
	call(`{"mode":"run","sql":"delete from blob"}`)
	call(`{"mode":"exec","sql":"pragma wal_checkpoint(truncate)"}`)
	before := size()
	call(`{"mode":"exec","sql":"pragma incremental_vacuum"}`)
	call(`{"mode":"exec","sql":"pragma wal_checkpoint(truncate)"}`)
	if free := call(`{"mode":"rows","sql":"pragma freelist_count"}`); !strings.Contains(free, `[[0]]`) {
		t.Fatal(free)
	}
	if after := size(); before < 1<<20 || after > 64<<10 {
		t.Fatalf("the file went from %d to %d bytes", before, after)
	}
}

func TestCloseDBLifecycle(t *testing.T) {
	closeDB() // safe before openDB (e.g. MYGO_GENERATE exits before WhenReady)
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	closeDB()
	closeDB() // idempotent
}

func TestDBReset(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "tavern.db")
	t.Setenv("TAVERN_DB", path)
	openDB()
	defer closeDB()

	// Seed an old user_version and a marker table.
	w := httptest.NewRecorder()
	serveDB(w, newDBRequest(`{"mode":"exec","sql":"create table old_data(v text); insert into old_data values ('keep'); pragma user_version = 24;"}`))
	if w.Code != 200 {
		t.Fatalf("seed failed: %d %s", w.Code, w.Body.String())
	}

	// GET is refused.
	wGet := httptest.NewRecorder()
	serveDBReset(wGet, httptest.NewRequest("GET", "/__db/reset", nil))
	if wGet.Code != 405 {
		t.Fatalf("expected 405, got %d", wGet.Code)
	}

	// POST backs up the old file and reopens a fresh empty database.
	wPost := httptest.NewRecorder()
	reqPost := httptest.NewRequest("POST", "/__db/reset", nil)
	reqPost.Header.Set("Content-Type", "application/json")
	serveDBReset(wPost, reqPost)
	if wPost.Code != 200 {
		t.Fatalf("reset failed: %d %s", wPost.Code, wPost.Body.String())
	}
	var reply struct{ Backup string }
	if err := json.Unmarshal(wPost.Body.Bytes(), &reply); err != nil || !strings.HasPrefix(reply.Backup, "tavern.db.v0-") {
		t.Fatalf("unexpected reset reply: %s", wPost.Body.String())
	}
	if _, err := os.Stat(filepath.Join(dir, reply.Backup)); err != nil {
		t.Fatalf("backup file missing: %v", err)
	}

	// Reopened DB has user_version = 0 and no old_data table.
	wVer := httptest.NewRecorder()
	serveDB(wVer, newDBRequest(`{"mode":"rows","sql":"pragma user_version"}`))
	if wVer.Code != 200 || !strings.Contains(wVer.Body.String(), "[[0]]") {
		t.Fatalf("expected fresh user_version 0, got %d %s", wVer.Code, wVer.Body.String())
	}
}

func TestDBSearchFTS5Trigram(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()
	call := func(body string, status int) string {
		t.Helper()
		w := httptest.NewRecorder()
		serveDB(w, newDBRequest(body))
		if w.Code != status {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	schema := `
		pragma foreign_keys = on;
		create table story (id integer primary key);
		create table node (story integer not null references story(id) on delete cascade, id integer not null, primary key (story, id));
		create table node_text (
			id integer primary key,
			story integer not null,
			node integer not null,
			text text not null default '',
			note text not null default '',
			prose text not null default '',
			is_turn integer not null default 0,
			unique(story, node),
			foreign key (story, node) references node(story, id) on delete cascade
		);
		create virtual table node_fts using fts5(text, note, prose, content='node_text', content_rowid='id', tokenize='trigram');
		create trigger node_text_ai after insert on node_text begin
			insert into node_fts(rowid, text, note, prose) values (new.id, new.text, new.note, new.prose);
		end;
		create trigger node_text_ad after delete on node_text begin
			insert into node_fts(node_fts, rowid, text, note, prose) values ('delete', old.id, old.text, old.note, old.prose);
		end;
		create trigger node_text_au after update on node_text
		when old.text is not new.text or old.note is not new.note or old.prose is not new.prose begin
			insert into node_fts(node_fts, rowid, text, note, prose) values ('delete', old.id, old.text, old.note, old.prose);
			insert into node_fts(rowid, text, note, prose) values (new.id, new.text, new.note, new.prose);
		end;
		insert into story values (1);
		insert into node values (1, 0);
		insert into node_text (story, node, text, prose, is_turn) values (1, 0, '雨夜刀客', '竹林深处见故人', 1);
	`
	req, _ := json.Marshal(map[string]any{"mode": "exec", "sql": schema})
	call(string(req), 200)

	// Trigram CJK match works in modernc.org/sqlite
	matchReq, _ := json.Marshal(map[string]any{
		"mode":   "rows",
		"sql":    "select nt.story, nt.node from node_fts join node_text nt on nt.id = node_fts.rowid where node_fts match ?",
		"params": []any{`"竹林深"`},
	})
	if body := call(string(matchReq), 200); !strings.Contains(body, `[[1,0]]`) {
		t.Fatalf("expected trigram hit, got %s", body)
	}

	// Update + cascade delete keep FTS5 integrity-check (rank=1) clean
	updateReq, _ := json.Marshal(map[string]any{
		"mode": "batch",
		"steps": []map[string]any{
			{"mode": "run", "sql": "update node_text set prose = ? where story = 1 and node = 0", "params": []any{"修订后的竹林深处"}},
			{"mode": "exec", "sql": "insert into node_fts(node_fts, rank) values('integrity-check', 1)"},
			{"mode": "run", "sql": "delete from story where id = 1"},
			{"mode": "exec", "sql": "insert into node_fts(node_fts, rank) values('integrity-check', 1)"},
		},
	})
	call(string(updateReq), 200)
	if body := call(string(matchReq), 200); !strings.Contains(body, `"rows":[]`) {
		t.Fatalf("expected empty after cascade delete, got %s", body)
	}
}

func TestExternal(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://example.com/a":     true,
		"http://example.com":        true,
		"mygo://localhost/":         false,
		"https://mygo.localhost/x":  false,
		"about:blank":               false,
		"data:text/plain,hi":        false,
		"blob:mygo://localhost/123": false,
	} {
		if got := external(raw); got != want {
			t.Errorf("external(%q) = %v, want %v", raw, got, want)
		}
	}
}

func TestCleanName(t *testing.T) {
	for raw, want := range map[string]string{
		"wuxia.yaml":          "wuxia.yaml",
		"雨夜刀客.md":             "雨夜刀客.md",
		"古风/武侠.pack.json":     "古风_武侠.pack.json",
		`a:b*c?"d<e>f|g.json`: "a_b_c__d_e_f_g.json",
		"bad\x00name\n.yaml":  "badname.yaml",
		"":                    "",
		".":                   "",
		"..":                  "",
		" / ":                 "_",
		// names Windows takes for devices, whatever their case or what follows the first dot
		"NUL":           "_NUL",
		"nul.md":        "_nul.md",
		"Con.pack.json": "_Con.pack.json",
		"PRN.yaml":      "_PRN.yaml",
		"aux":           "_aux",
		"COM1.md":       "_COM1.md",
		"com9":          "_com9",
		"LPT1.json":     "_LPT1.json",
		"lpt9.tar.gz":   "_lpt9.tar.gz",
		"NUL .md":       "_NUL .md",
		"COM².md":       "_COM².md",
		// and names that only look like them
		"NULL.md":    "NULL.md",
		"CONSOLE.md": "CONSOLE.md",
		"COM.md":     "COM.md",
		"COM10.md":   "COM10.md",
		"LPT.md":     "LPT.md",
		"my.NUL":     "my.NUL",
		"auxiliary":  "auxiliary",
	} {
		if got := cleanName(raw); got != want {
			t.Errorf("cleanName(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestNativeEndpointGuards(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "tavern.db"))
	openDB()
	defer closeDB()

	saveCalls := 0
	origSaveCopy := saveCopy
	saveCopy = func(_, name string) (string, error) {
		saveCalls++
		return name, nil
	}
	t.Cleanup(func() { saveCopy = origSaveCopy })

	handler := appProtocolHandler(http.NotFoundHandler())

	type endpoint struct {
		name        string
		target      string
		body        string
		contentType string
		direct      http.HandlerFunc
	}
	endpoints := []endpoint{
		{
			name:        "db",
			target:      "mygo://localhost/__db",
			body:        `{"mode":"rows","sql":"SELECT 1"}`,
			contentType: "application/json",
			direct:      serveDB,
		},
		{
			name:        "db-reset",
			target:      "mygo://localhost/__db/reset",
			body:        "",
			contentType: "application/json",
			direct:      serveDBReset,
		},
		{
			name:        "save",
			target:      "mygo://localhost/__save?name=probe.txt",
			body:        "probe-export-bytes",
			contentType: "application/octet-stream",
			direct:      serveSave,
		},
	}

	makeReq := func(ep endpoint, method string, headers map[string]string) *http.Request {
		var r *http.Request
		if ep.body != "" {
			r = httptest.NewRequest(method, ep.target, strings.NewReader(ep.body))
		} else {
			r = httptest.NewRequest(method, ep.target, nil)
		}
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		return r
	}

	for _, ep := range endpoints {
		t.Run(ep.name, func(t *testing.T) {
			// Combined cross-origin simple request from a sandboxed frame must be rejected (403/415).
			for _, via := range []struct {
				label string
				fn    http.HandlerFunc
			}{
				{"direct", ep.direct},
				{"router", handler},
			} {
				rec := httptest.NewRecorder()
				via.fn(rec, makeReq(ep, http.MethodPost, map[string]string{
					"Origin":         "null",
					"Sec-Fetch-Site": "cross-site",
					"Content-Type":   "text/plain",
				}))
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s sandbox simple POST: got %d, want 403", via.label, rec.Code)
				}
			}

			// Non-POST methods are rejected with 405 and Allow: POST.
			for _, method := range []string{http.MethodGet, http.MethodOptions, http.MethodPut} {
				rec := httptest.NewRecorder()
				ep.direct(rec, makeReq(ep, method, map[string]string{
					"Origin":       "mygo://localhost",
					"Content-Type": ep.contentType,
				}))
				if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodPost {
					t.Fatalf("%s: got %d Allow=%q, want 405 Allow=POST", method, rec.Code, rec.Header().Get("Allow"))
				}
			}

			// Forbidden origins and fetch sites are rejected with 403.
			for _, hdrs := range []map[string]string{
				{"Origin": "null", "Content-Type": ep.contentType},
				{"Origin": "https://evil.example", "Content-Type": ep.contentType},
				{"Origin": "http://localhost", "Content-Type": ep.contentType},
				{"Origin": "mygo://localhost:8080", "Content-Type": ep.contentType},
				{"Origin": "mygo://localhost", "Sec-Fetch-Site": "cross-site", "Content-Type": ep.contentType},
				{"Origin": "https://mygo.localhost", "Sec-Fetch-Site": "same-site", "Content-Type": ep.contentType},
				{"Sec-Fetch-Site": "cross-site", "Content-Type": ep.contentType},
			} {
				rec := httptest.NewRecorder()
				ep.direct(rec, makeReq(ep, http.MethodPost, hdrs))
				if rec.Code != http.StatusForbidden {
					t.Fatalf("headers %v: got %d, want 403", hdrs, rec.Code)
				}
			}

			// CORS-safelisted and missing/wrong Content-Type values are rejected with 415.
			for _, ct := range []string{
				"",
				"text/plain",
				"text/plain; charset=utf-8",
				"application/x-www-form-urlencoded",
				"multipart/form-data; boundary=abc",
				"application/xml",
			} {
				hdrs := map[string]string{"Origin": "mygo://localhost"}
				if ct != "" {
					hdrs["Content-Type"] = ct
				}
				rec := httptest.NewRecorder()
				ep.direct(rec, makeReq(ep, http.MethodPost, hdrs))
				if rec.Code != http.StatusUnsupportedMediaType {
					t.Fatalf("Content-Type %q: got %d, want 415", ct, rec.Code)
				}
			}

			if ep.name == "save" && saveCalls != 0 {
				t.Fatalf("rejected save requests called saveCopy %d times", saveCalls)
			}

			// Valid same-origin POSTs from desktop/iOS, Android, and WebViews omitting Origin/Sec-Fetch-Site succeed.
			for _, hdrs := range []map[string]string{
				{"Origin": "mygo://localhost", "Sec-Fetch-Site": "same-origin", "Content-Type": ep.contentType},
				{"Origin": "https://mygo.localhost", "Sec-Fetch-Site": "same-origin", "Content-Type": ep.contentType},
				{"Origin": "https://mygo.localhost", "Sec-Fetch-Site": "none", "Content-Type": ep.contentType + "; charset=utf-8"},
				{"Content-Type": ep.contentType},
				{"Sec-Fetch-Site": "same-origin", "Content-Type": ep.contentType},
			} {
				rec := httptest.NewRecorder()
				handler(rec, makeReq(ep, http.MethodPost, hdrs))
				if rec.Code != http.StatusOK {
					t.Fatalf("valid headers %v: got %d (%s), want 200", hdrs, rec.Code, rec.Body.String())
				}
			}
		})
	}
}
