// The standalone app (#212): the client and the whole server run in the system web view (web/entry.ts); Go holds
// the library's SQLite (db.go), saves exports where the user picks (save.go), keeps the appearance the player picked
// and writes to the clipboard for the page (host.go), brings the page back when the system ends its process
// (recovery.go), reaches other origins for the page (MyGo's fetch plugin: no CORS, streams), and on a desktop lets an
// outside agent reach the server in the page, when the player turns that on (loopback.go).
package main

import (
	"embed"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"runtime"
	"strings"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/locales/zh-Hans"
	"github.com/egoist/mygo/plugins/fetch"
	"github.com/egoist/mygo/protocol"
)

//go:embed all:dist
var dist embed.FS

// external: a web page outside the app, whose own pages are mygo://localhost (https://mygo.localhost on Android).
func external(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && !strings.HasSuffix(u.Hostname(), ".localhost")
}

// isAppOrigin reports whether r came from the app's own page (mygo://localhost, or https://mygo.localhost on Android).
// Some WebViews omit Origin or Sec-Fetch-Site on same-origin requests, so absent headers are allowed, while any present
// header naming another origin or fetch site (including opaque "null" from a sandboxed frame) is rejected.
func isAppOrigin(r *http.Request) bool {
	if origin := r.Header.Get("Origin"); origin != "" && origin != "mygo://localhost" && origin != "https://mygo.localhost" {
		return false
	}
	if site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); site != "" && site != "same-origin" && site != "none" {
		return false
	}
	return true
}

// requireAppPost guards native mutation endpoints (/__db, /__db/reset, /__save): only POST from the app's own page
// carrying the expected non-safelisted Content-Type is accepted, so cross-origin simple requests from sandboxed frames
// or external pages are refused.
func requireAppPost(w http.ResponseWriter, r *http.Request, wantContentType string) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	if !isAppOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return false
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != wantContentType {
		http.Error(w, "unsupported media type", http.StatusUnsupportedMediaType)
		return false
	}
	return true
}

func appProtocolHandler(files http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/__db":
			serveDB(w, r)
		case "/__db/reset":
			serveDBReset(w, r)
		case "/__save":
			serveSave(w, r)
		default:
			// the cards' bundle files (media.go), for the page and its sandboxed frames alike
			if strings.HasPrefix(r.URL.Path, mediaPrefix) {
				serveMedia(w, r)
				return
			}
			files.ServeHTTP(w, r)
		}
	}
}

// phone: the two targets whose app is one full-screen window the system puts in the background and may end there.
func phone(goos string) bool { return goos == "ios" || goos == "android" }

// backgroundColor is what the window paints before the page does, by the client's tokens (tokens.css): a phone's
// top surface is --surface-1, and Android paints the strips behind its system bars with this colour, so it has to be
// the page's own; a desktop's canvas is --surface-0. light-dark() follows the appearance in force (host.go).
func backgroundColor(goos string) string {
	if phone(goos) {
		return "light-dark(#fcfcfb, #151515)"
	}
	return "light-dark(#f9f9f7, #0b0b0b)"
}

func main() {
	// Two desktop instances would write one library at once; a second launch brings the first forward instead.
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}
	mygo.App.SetLanguages("en", "zh-CN")
	web, _ := fs.Sub(dist, "dist")
	files := protocol.FileServer(web)
	protocol.HandleFunc("mygo", appProtocolHandler(files))
	mygo.Use(fetch.New(fetchOptions()))
	// what the page asks of the host beyond its files: the clipboard, appearance, locale, and unified updater (web/host.ts, tavernHost)
	mygo.Bind(Host{})
	mygo.App.WhenReady(func() {
		// Before the first window: its background, the status bar, the keyboard and the page's own
		// prefers-color-scheme then agree from the first frame (where the system lets the app pick: not Android
		// before 12, host.go).
		applyAppearance(savedAppearance())
		if menu := appMenu(runtime.GOOS); menu != nil {
			mygo.App.SetMenu(menu)
			mygo.App.OnLocaleChanged(func(string) {
				if m := appMenu(runtime.GOOS); m != nil {
					mygo.App.SetMenu(m)
				}
			})
		}
		var win *mygo.Window
		var openWindow func(url string) *mygo.Window
		// A web content process the system killed (memory, mostly on phones) leaves Go and the library running: the
		// page is loaded again, whose library opens with a rollback of any write it was in (web/sqlite.ts). By its
		// address and not a reload: with the process gone the web view may hold no page to reload. Android's WebView
		// is dead once its render process is gone: a fresh window replaces it before closing it.
		back := newRecovery(phone(runtime.GOOS), func() {
			if win.IsDestroyed() {
				return
			}
			if runtime.GOOS == "android" {
				dead := win
				win = openWindow(recoveredURL)
				dead.Close()
				return
			}
			if err := win.Page().LoadURL(recoveredURL); err != nil {
				log.Print("the page could not be loaded again after its process ended: ", err)
			}
		})
		openWindow = func(url string) *mygo.Window {
			w := mygo.NewWindow(mygo.WindowOptions{
				Title:           "Effect Tavern",
				Width:           1280,
				Height:          820,
				MinWidth:        360,
				MinHeight:       480,
				StateKey:        "main",
				BackgroundColor: backgroundColor(runtime.GOOS),
				URL:             url,
				// The page's sound starts only from the player's own toggle (home's music box); this lets it come back
				// by itself when the app returns to the front, instead of waiting for another touch.
				Page: mygo.PageOptions{Autoplay: mygo.AutoplayAllow},
			})
			w.Page().OnRenderProcessGone(func(string) {
				if w == win {
					back.gone()
				}
			})
			// Windows and Linux tell of no app becoming active: on a desktop the window taking the keyboard is the
			// player coming back to it. A phone's window keeps it in the background, so there it says nothing.
			if !phone(runtime.GOOS) {
				w.OnFocus(back.activated)
			}
			// The window holds the app alone: a web page it would navigate to (a link in a card's text, say) opens in
			// the system's browser instead, where the player can come back from it.
			w.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
				if external(e.URL) {
					e.PreventDefault()
					mygo.Shell.OpenExternal(e.URL)
				}
			})
			// The web view's own menu offers to reload the page and to walk its history, which here is one page
			// holding the server: gone, with the inspector; what the system adds to a selection or a text field
			// (look up, translate, cut and paste, spelling) stays.
			w.Page().OnContextMenu(trimContextMenu)
			return w
		}
		openDB()
		getUpdater().Start()
		getLoopback().start()
		mygo.App.OnQuit(func() {
			getLoopback().stop()
			getUpdater().Stop()
			closeDB()
		})
		win = openWindow("/")
		mygo.App.OnDidBecomeActive(back.activated)
		mygo.App.OnDidResignActive(back.resigned)
		if phone(runtime.GOOS) {
			// a phone's app in the background and in front again; a desktop has no use for the watch this starts
			mygo.Power.OnSuspend(back.resigned)
			mygo.Power.OnResume(back.activated)
		}
		show := func() {
			if win.IsDestroyed() {
				win = openWindow("/")
				return
			}
			win.Show()
			win.Restore()
			win.Focus()
		}
		onMenuCheckForUpdates = func() {
			show()
			getUpdater().TriggerFromMenu()
		}
		mygo.App.OnSecondInstance(func([]string, string) { show() })
		if runtime.GOOS == "darwin" {
			// A Mac app outlives its last window: it stays in the Dock, the library open, and a click on its icon
			// with no window on screen opens one, or brings back the one that was minimized or hidden.
			mygo.App.OnWindowAllClosed(func() {})
			mygo.App.OnActivate(func(hasVisibleWindows bool) {
				if !hasVisibleWindows {
					show()
				}
			})
		}
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
