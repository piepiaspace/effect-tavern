// The pool of cards' bundle files (#265), the app's side of the page's MediaCas (web/media-cas.ts): one immutable file
// per object under <user data>/cas/sha256/<ab>/<hash>, the layout of the server's (server/src/media-cas-fs.ts). The
// library keeps the pointers through /__db; the bytes come and go here and never cross that bridge, and nothing here
// touches SQLite.
//
//	GET/HEAD /__media/<hash>.<ext>  an object as the page and its sandboxes load it (<img>, <audio>, @font-face): a
//	                                type from the closed list only, inert, cross-origin, immutable; Range and ETag
//	GET/HEAD /__media/<hash>        the same bytes untyped, for the page's own reads (an export, a probe)
//	PUT      /__media/<hash>        the bytes, kept only when they hash to <hash>
//	POST     /__media/gc            {"hashes": [...]}: objects no pointer reaches any more
//
// Writes are the page's alone, and nothing else in the window can send one. The card's own documents run in opaque
// srcdoc frames (client src/frontend/surfaces.tsx: sandbox="allow-scripts", origin null) under a CSP with
// connect-src 'none' (runtime src/frontend/document.ts): no fetch, XHR or beacon leaves them, and without
// allow-forms no form either; what they can make is a GET by an element or a navigation. A PUT would need a CORS
// preflight this handler never grants (OPTIONS is a 405). Beyond that, a write that says it comes from an opaque
// origin is refused outright.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

// mediaFormats mirrors runtime src/media.ts MEDIA_FORMATS, extension to type; test/page.test.ts keeps the two equal.
var mediaFormats = map[string]string{
	"webp":  "image/webp",
	"png":   "image/png",
	"jpg":   "image/jpeg",
	"gif":   "image/gif",
	"avif":  "image/avif",
	"mp3":   "audio/mpeg",
	"ogg":   "audio/ogg",
	"opus":  "audio/ogg",
	"m4a":   "audio/mp4",
	"wav":   "audio/wav",
	"flac":  "audio/flac",
	"mp4":   "video/mp4",
	"webm":  "video/webm",
	"woff2": "font/woff2",
	"woff":  "font/woff",
	"ttf":   "font/ttf",
	"otf":   "font/otf",
}

const mediaPrefix = "/__media/"

// mediaHash: 64 lowercase hex digits, the only names the pool has.
func mediaHash(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func mediaRoot() (string, error) {
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "cas", "sha256"), nil
}

func mediaPath(root, hash string) string { return filepath.Join(root, hash[:2], hash) }

func serveMedia(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	// on every answer, a 404 too: a sandbox's load of a missing file fails as missing, not as a CORS error
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	name := strings.TrimPrefix(r.URL.Path, mediaPrefix)
	if name == "gc" {
		if r.Method != http.MethodPost {
			refuseMethod(w, "POST")
			return
		}
		mediaGC(w, r)
		return
	}
	hash, ext, typed := strings.Cut(name, ".")
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		mime := "application/octet-stream"
		if typed {
			var ok bool
			if mime, ok = mediaFormats[ext]; !ok {
				http.NotFound(w, r)
				return
			}
		}
		if !mediaHash(hash) {
			http.NotFound(w, r)
			return
		}
		mediaGet(w, r, hash, mime)
	case http.MethodPut:
		if typed {
			refuseMethod(w, "GET, HEAD")
			return
		}
		mediaPut(w, r, hash)
	default:
		if typed {
			refuseMethod(w, "GET, HEAD")
		} else {
			refuseMethod(w, "GET, HEAD, PUT")
		}
	}
}

func refuseMethod(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
}

// fromSandbox reports whether a media write came from outside the app's own page (an opaque "null" origin from a
// sandboxed frame, an external origin, or a cross-site fetch).
func fromSandbox(r *http.Request) bool { return !isAppOrigin(r) }

func mediaGet(w http.ResponseWriter, r *http.Request, hash, mime string) {
	root, err := mediaRoot()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	f, err := os.Open(mediaPath(root, hash))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			http.NotFound(w, r)
		} else {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", mime)
	h.Set("Cache-Control", "public, max-age=31536000, immutable")
	h.Set("ETag", `"`+hash+`"`)
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	// Range (206, 416), HEAD and If-None-Match (304) by the ETag; no modification time: the name is the content
	http.ServeContent(w, r, "", time.Time{}, f)
}

func mediaPut(w http.ResponseWriter, r *http.Request, hash string) {
	if fromSandbox(r) {
		http.Error(w, "the media pool takes writes from the app's page only", http.StatusForbidden)
		return
	}
	if !mediaHash(hash) {
		http.Error(w, "not a media hash: "+hash, http.StatusBadRequest)
		return
	}
	root, err := mediaRoot()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	target := mediaPath(root, hash)
	if _, err := os.Stat(target); err == nil {
		w.WriteHeader(http.StatusNoContent) // already here: the same bytes by their name
		return
	}
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// beside its target and renamed over it: a reader never sees half an object, a crash leaves a temp file only
	tmp, err := os.CreateTemp(dir, hash+".tmp.*")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer os.Remove(tmp.Name()) // gone by the rename when it is kept
	sum := sha256.New()
	_, err = io.Copy(io.MultiWriter(tmp, sum), r.Body)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		http.Error(w, "the bytes could not be written: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != hash {
		http.Error(w, "media bytes hash to "+got+", not "+hash, http.StatusBadRequest)
		return
	}
	if err := os.Rename(tmp.Name(), target); err != nil {
		// Windows will not rename over a file: another put of the same bytes got there first, which is as good
		if _, serr := os.Stat(target); serr != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func mediaGC(w http.ResponseWriter, r *http.Request) {
	if fromSandbox(r) {
		http.Error(w, "the media pool takes writes from the app's page only", http.StatusForbidden)
		return
	}
	var body struct {
		Hashes []string `json:"hashes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&body); err != nil {
		http.Error(w, "the body is not {\"hashes\": [...]}: "+err.Error(), http.StatusBadRequest)
		return
	}
	for _, hash := range body.Hashes {
		if !mediaHash(hash) {
			http.Error(w, "not a media hash: "+hash, http.StatusBadRequest)
			return
		}
	}
	root, err := mediaRoot()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// Every hash is tried; one that cannot go (open elsewhere on Windows, say) stays an orphan, which is harmless,
	// and the page hears of it.
	var failed error
	for _, hash := range body.Hashes {
		if err := os.Remove(mediaPath(root, hash)); err != nil && !errors.Is(err, fs.ErrNotExist) && failed == nil {
			failed = err
		}
	}
	if failed != nil {
		http.Error(w, failed.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
