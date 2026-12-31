package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

// A pool in a fresh user data directory, and one call against it.
func mediaPool(t *testing.T) (string, func(method, path, body string, header ...string) *httptest.ResponseRecorder) {
	t.Helper()
	dir := t.TempDir()
	mygo.App.SetPath(mygo.PathUserData, dir)
	t.Cleanup(func() { mygo.App.SetPath(mygo.PathUserData, "") })
	return filepath.Join(dir, "cas", "sha256"), func(method, path, body string, header ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "mygo://localhost"+path, strings.NewReader(body))
		for i := 0; i+1 < len(header); i += 2 {
			r.Header.Set(header[i], header[i+1])
		}
		w := httptest.NewRecorder()
		serveMedia(w, r)
		return w
	}
}

func hashOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func wantCommon(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	for k, v := range map[string]string{
		"Access-Control-Allow-Origin":  "*",
		"X-Content-Type-Options":       "nosniff",
		"Cross-Origin-Resource-Policy": "cross-origin",
	} {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s = %q on a %d, want %q", k, got, w.Code, v)
		}
	}
}

func TestMediaPutVerifiesTheHash(t *testing.T) {
	root, call := mediaPool(t)
	bytes := "\x89PNG\r\n\x1a\nfaces"
	hash := hashOf(bytes)
	if w := call("PUT", "/__media/"+hash, "something else"); w.Code != 400 || !strings.Contains(w.Body.String(), "not "+hash) {
		t.Fatalf("a mismatch: %d %s", w.Code, w.Body)
	}
	if left, _ := os.ReadDir(filepath.Join(root, hash[:2])); len(left) != 0 {
		t.Fatalf("a refused put left %v behind", left)
	}
	for range 2 { // idempotent
		if w := call("PUT", "/__media/"+hash, bytes); w.Code != 204 {
			t.Fatalf("put: %d %s", w.Code, w.Body)
		}
	}
	if got, err := os.ReadFile(filepath.Join(root, hash[:2], hash)); err != nil || string(got) != bytes {
		t.Fatalf("stored %q, %v", got, err)
	}
	if left, _ := os.ReadDir(filepath.Join(root, hash[:2])); len(left) != 1 {
		t.Fatalf("the object's directory holds %v, want the object alone", left)
	}
	for _, bad := range []string{"ABC", strings.ToUpper(hash), hash[:63] + "g", hash + "0"} {
		if w := call("PUT", "/__media/"+bad, bytes); w.Code != 400 {
			t.Errorf("PUT %s: %d", bad, w.Code)
		}
	}
	if w := call("PUT", "/__media/"+hash+".png", bytes); w.Code != 405 || w.Header().Get("Allow") != "GET, HEAD" {
		t.Errorf("PUT to a typed name: %d %q", w.Code, w.Header().Get("Allow"))
	}
	// an opaque or non-app origin (a sandboxed frame or external site) writes nothing, a hash that is right or not
	for _, hdr := range [][]string{
		{"Origin", "null"},
		{"Origin", "https://evil.example"},
		{"Origin", "mygo://localhost", "Sec-Fetch-Site", "cross-site"},
	} {
		if w := call("PUT", "/__media/"+hashOf("x"), "x", hdr...); w.Code != 403 {
			t.Errorf("a non-app put (%v): %d", hdr, w.Code)
		}
	}
	if _, err := os.Stat(filepath.Join(root, hashOf("x")[:2], hashOf("x"))); err == nil {
		t.Error("a sandbox's put was kept")
	}
	if w := call("PUT", "/__media/"+hashOf("y"), "y", "Origin", "mygo://localhost", "Sec-Fetch-Site", "same-origin"); w.Code != 204 {
		t.Errorf("the page's put with its origin: %d", w.Code)
	}
	if w := call("PUT", "/__media/"+hashOf("z"), "z", "Origin", "https://mygo.localhost", "Sec-Fetch-Site", "same-origin"); w.Code != 204 {
		t.Errorf("Android page's put with its origin: %d", w.Code)
	}
}

func TestMediaGet(t *testing.T) {
	_, call := mediaPool(t)
	bytes := "0123456789"
	hash := hashOf(bytes)
	if w := call("GET", "/__media/"+hash+".png", ""); w.Code != 404 {
		t.Fatalf("before the put: %d", w.Code)
	} else {
		wantCommon(t, w)
	}
	call("PUT", "/__media/"+hash, bytes)

	w := call("GET", "/__media/"+hash+".png", "")
	wantCommon(t, w)
	for k, v := range map[string]string{
		"Content-Type":            "image/png",
		"Cache-Control":           "public, max-age=31536000, immutable",
		"Content-Security-Policy": "default-src 'none'; sandbox",
		"ETag":                    `"` + hash + `"`,
		"Accept-Ranges":           "bytes",
		"Content-Length":          "10",
	} {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	if w.Code != 200 || w.Body.String() != bytes {
		t.Fatalf("GET: %d %q", w.Code, w.Body)
	}

	w = call("GET", "/__media/"+hash+".mp3", "", "Range", "bytes=2-5")
	wantCommon(t, w)
	if w.Code != 206 || w.Body.String() != "2345" || w.Header().Get("Content-Range") != "bytes 2-5/10" || w.Header().Get("Content-Type") != "audio/mpeg" {
		t.Fatalf("a range: %d %q %v", w.Code, w.Body, w.Header())
	}
	if w = call("GET", "/__media/"+hash+".mp3", "", "Range", "bytes=-3"); w.Code != 206 || w.Body.String() != "789" {
		t.Fatalf("a suffix range: %d %q", w.Code, w.Body)
	}
	w = call("GET", "/__media/"+hash+".mp3", "", "Range", "bytes=10-")
	wantCommon(t, w)
	if w.Code != 416 || w.Header().Get("Content-Range") != "bytes */10" {
		t.Fatalf("past the end: %d %v", w.Code, w.Header())
	}

	w = call("HEAD", "/__media/"+hash+".webm", "")
	if w.Code != 200 || w.Body.Len() != 0 || w.Header().Get("Content-Length") != "10" || w.Header().Get("Content-Type") != "video/webm" {
		t.Fatalf("HEAD: %d %q %v", w.Code, w.Body, w.Header())
	}
	if w = call("GET", "/__media/"+hash+".png", "", "If-None-Match", `"`+hash+`"`); w.Code != 304 {
		t.Fatalf("a revalidation: %d", w.Code)
	}

	// untyped, for the page's own reads
	if w = call("GET", "/__media/"+hash, ""); w.Code != 200 || w.Body.String() != bytes || w.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("untyped: %d %v", w.Code, w.Header())
	}
	if w = call("HEAD", "/__media/"+hashOf("absent"), ""); w.Code != 404 {
		t.Fatalf("HEAD of an absent object: %d", w.Code)
	}

	// a type outside the closed list, or a name that is no hash, is nothing here
	for _, path := range []string{hash + ".svg", hash + ".html", hash + ".PNG", hash + ".", "ABC.png", hash[:2] + "/" + hash + ".png", "../" + hash + ".png"} {
		w := call("GET", "/__media/"+path, "")
		wantCommon(t, w)
		if w.Code != 404 {
			t.Errorf("GET %s: %d", path, w.Code)
		}
		if ct := w.Header().Get("Content-Type"); strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "text/html") {
			t.Errorf("GET %s typed %q", path, ct)
		}
	}
	for _, method := range []string{"POST", "DELETE", "OPTIONS"} {
		if w := call(method, "/__media/"+hash+".png", ""); w.Code != 405 {
			t.Errorf("%s: %d", method, w.Code)
		} else {
			wantCommon(t, w)
		}
	}
	if w := call("OPTIONS", "/__media/"+hash, ""); w.Code != 405 || w.Header().Get("Allow") != "GET, HEAD, PUT" {
		t.Errorf("a preflight is granted nothing: %d %q", w.Code, w.Header().Get("Allow"))
	}
}

func TestMediaGC(t *testing.T) {
	root, call := mediaPool(t)
	a, b := hashOf("a"), hashOf("b")
	call("PUT", "/__media/"+a, "a")
	call("PUT", "/__media/"+b, "b")
	gc := func(body string, header ...string) int {
		return call("POST", "/__media/gc", body, append([]string{"Content-Type", "application/json"}, header...)...).Code
	}
	if code := gc(`{"hashes":["` + a + `","nope"]}`); code != 400 {
		t.Fatalf("a bad hash: %d", code)
	}
	if _, err := os.Stat(filepath.Join(root, a[:2], a)); err != nil {
		t.Fatal("a refused gc deleted", err)
	}
	if code := gc(`{"hashes":["`+a+`"]}`, "Origin", "null"); code != 403 {
		t.Fatalf("a sandbox's gc: %d", code)
	}
	if code := gc(`{"hashes":["`+a+`"]}`, "Origin", "https://evil.example"); code != 403 {
		t.Fatalf("an external origin's gc: %d", code)
	}
	if code := gc(`{"hashes":["`+a+`"]}`, "Origin", "mygo://localhost", "Sec-Fetch-Site", "cross-site"); code != 403 {
		t.Fatalf("a cross-site gc: %d", code)
	}
	if code := gc("not json"); code != 400 {
		t.Fatalf("not json: %d", code)
	}
	for range 2 { // idempotent: a hash already gone is no error
		if code := gc(`{"hashes":["` + a + `","` + hashOf("never") + `"]}`); code != 204 {
			t.Fatalf("gc: %d", code)
		}
	}
	if _, err := os.Stat(filepath.Join(root, a[:2], a)); !os.IsNotExist(err) {
		t.Fatal("a is still here", err)
	}
	if w := call("GET", "/__media/"+b, ""); w.Code != 200 {
		t.Fatal("b went with a")
	}
	if w := call("GET", "/__media/gc", ""); w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "POST" {
		t.Fatalf("GET gc: %d", w.Code)
	}
}
