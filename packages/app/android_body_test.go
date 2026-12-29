package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// web/sqlite.ts sends the body of its synchronous requests over MyGo's Android bridge by hand, in the form MyGo's own
// script uses among itself. A MyGo that changes the form leaves the app unable to open its library, on Android alone.
func TestAndroidBodyBridge(t *testing.T) {
	dir, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/egoist/mygo").Output()
	if err != nil {
		t.Fatal(err)
	}
	host, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "internal/mobile/android/mygo/src/main/java/dev/mygo/WebWindow.kt"))
	if err != nil {
		t.Fatal(err)
	}
	for _, form := range []string{
		`window.mygoAndroid.postMessage('\u0000b' + id + ':' + btoa(s))`,
		`BODY_HEADER = "X-MyGo-Body"`,
	} {
		if !strings.Contains(string(host), form) {
			t.Errorf("MyGo's Android host no longer has %s: bring web/sqlite.ts to its new form", form)
		}
	}
}
