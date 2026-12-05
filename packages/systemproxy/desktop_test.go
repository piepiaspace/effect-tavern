package systemproxy

import (
	"context"
	"errors"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestCacheKeyByPlatform(t *testing.T) {
	u1, _ := url.Parse("https://api.example.com/public")
	u2, _ := url.Parse("https://api.example.com/private")
	if cacheKey("darwin", u1) != cacheKey("darwin", u2) {
		t.Fatalf("darwin should key by origin: %q vs %q", cacheKey("darwin", u1), cacheKey("darwin", u2))
	}
	for _, goos := range []string{"windows", "linux"} {
		if cacheKey(goos, u1) == cacheKey(goos, u2) {
			t.Fatalf("%s must distinguish paths on same host: %q", goos, cacheKey(goos, u1))
		}
	}
}

func TestLookupCache(t *testing.T) {
	orig := lookupFn
	t.Cleanup(func() {
		lookupFn = orig
		cacheMu.Lock()
		clear(cache)
		cacheMu.Unlock()
	})
	cacheMu.Lock()
	clear(cache)
	cacheMu.Unlock()

	calls := 0
	lookupFn = func(_ context.Context, _ *url.URL) (*url.URL, error) {
		calls++
		return url.Parse("http://proxy.test:7890")
	}

	u1, _ := url.Parse("https://api.example.com/v1/chat")
	u2, _ := url.Parse("https://api.example.com/v1/chat")
	u3, _ := url.Parse("https://other.example.com/v1/chat")

	got1, err := Lookup(context.Background(), u1)
	if err != nil || got1.String() != "http://proxy.test:7890" {
		t.Fatalf("first lookup: %v, %v", got1, err)
	}
	// Identical URL must hit cache on every platform.
	got2, err := Lookup(context.Background(), u2)
	if err != nil || got2.String() != "http://proxy.test:7890" {
		t.Fatalf("second lookup: %v, %v", got2, err)
	}
	if calls != 1 {
		t.Fatalf("expected 1 lookup call for identical URL, got %d", calls)
	}
	// Different host must miss cache.
	if _, err := Lookup(context.Background(), u3); err != nil {
		t.Fatalf("third lookup: %v", err)
	}
	if calls != 2 {
		t.Fatalf("expected 2 lookup calls after different host, got %d", calls)
	}
	// Expired entry must miss cache.
	k1 := cacheKey(runtime.GOOS, u1)
	cacheMu.Lock()
	entry := cache[k1]
	entry.until = time.Now().Add(-time.Second)
	cache[k1] = entry
	cacheMu.Unlock()
	if _, err := Lookup(context.Background(), u1); err != nil {
		t.Fatalf("expired lookup: %v", err)
	}
	if calls != 3 {
		t.Fatalf("expected 3 lookup calls after expiry, got %d", calls)
	}
}

func TestLookupCancellation(t *testing.T) {
	orig := lookupFn
	t.Cleanup(func() {
		lookupFn = orig
		cacheMu.Lock()
		clear(cache)
		cacheMu.Unlock()
	})
	cacheMu.Lock()
	clear(cache)
	cacheMu.Unlock()

	release := make(chan struct{})
	defer close(release)
	started := make(chan struct{})
	lookupFn = func(_ context.Context, _ *url.URL) (*url.URL, error) {
		close(started)
		<-release
		return url.Parse("http://proxy.test:7890")
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-started
		cancel()
	}()

	u, _ := url.Parse("https://blocked.example.com/v1")
	start := time.Now()
	got, err := Lookup(ctx, u)
	elapsed := time.Since(start)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got proxy=%v err=%v", got, err)
	}
	if got != nil {
		t.Fatalf("expected nil proxy on cancellation, got %v", got)
	}
	if elapsed > time.Second {
		t.Fatalf("Lookup did not return promptly on cancel: took %v", elapsed)
	}
}

func TestFirstSupported(t *testing.T) {
	for _, tc := range []struct {
		list    []string
		want    string
		wantErr string
	}{
		{[]string{"direct://"}, "", ""},
		{[]string{"direct://", "http://proxy.test:8080"}, "", ""},
		{[]string{"socks4://proxy.test:1080", "direct://"}, "", ""},
		{[]string{"socks4://proxy.test:1080"}, "", "unsupported system proxy: socks4://proxy.test:1080"},
		{[]string{"socks4://old.test:1080", "socks://proxy.test:1080"}, "socks5://proxy.test:1080", ""},
		{[]string{"http://user:pass@proxy.test:8080"}, "http://user:pass@proxy.test:8080", ""},
		{[]string{"socks5h://proxy.test:1080"}, "socks5h://proxy.test:1080", ""},
		{[]string{"ftp://proxy.test:21"}, "", "unsupported system proxy: ftp://proxy.test:21"},
		{nil, "", ""},
		{[]string{}, "", ""},
	} {
		got, err := firstSupported(tc.list)
		if tc.wantErr != "" {
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("firstSupported(%v) err = %v, want substring %q", tc.list, err, tc.wantErr)
			}
			if got != nil {
				t.Errorf("firstSupported(%v) = %v, want nil on error", tc.list, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("firstSupported(%v) unexpected error: %v", tc.list, err)
			continue
		}
		if (got == nil && tc.want != "") || (got != nil && got.String() != tc.want) {
			t.Errorf("firstSupported(%v) = %v, want %q", tc.list, got, tc.want)
		}
	}
}

func TestWinBypassedSchemeAndPort(t *testing.T) {
	mustURL := func(raw string) *url.URL {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("url.Parse(%q): %v", raw, err)
		}
		return u
	}
	for _, tc := range []struct {
		list   string
		target string
		want   bool
	}{
		{"http://api.test:8080", "http://api.test:8080/path", true},
		{"http://api.test:8080", "https://api.test:9443/path", false},
		{"http://api.test:8080", "https://api.test:8080/path", false},
		{"http://api.test:8080", "http://api.test:9443/path", false},
		{"http://api.test:80", "http://api.test/path", true},
		{"https://api.test:443", "https://api.test/path", true},
		{"api.test:8443", "https://api.test:8443/path", true},
		{"api.test:8443", "https://api.test/path", false},
		{"[::1]:8080", "http://[::1]:8080/path", true},
		{"[::1]:8080", "http://[::1]:9090/path", false},
		{"[::1]", "http://[::1]:9090/path", true},
		{"::1", "http://[::1]:9090/path", true},
		{"fd00::/8", "https://[fd12::1]/path", true},
		{"http://intranet.test:8080;<-loopback>", "http://intranet.test:8080/v1", true},
		{"http://intranet.test:8080;<-loopback>", "https://intranet.test/v1", false},
	} {
		got := winBypassed(tc.list, mustURL(tc.target))
		if got != tc.want {
			t.Errorf("winBypassed(%q, %q) = %v, want %v", tc.list, tc.target, got, tc.want)
		}
	}
}

func TestWinStatic(t *testing.T) {
	httpsTarget, _ := url.Parse("https://api.example.com/v1")
	httpTarget, _ := url.Parse("http://api.example.com/v1")
	localTarget, _ := url.Parse("http://intranet/v1")
	cidrTarget, _ := url.Parse("https://10.2.3.4/v1")
	subTarget, _ := url.Parse("https://sub.corp.test/v1")

	for _, tc := range []struct {
		proxy, bypass string
		target        *url.URL
		want          string
	}{
		{"127.0.0.1:7890", "", httpsTarget, "http://127.0.0.1:7890"},
		{"http=127.0.0.1:8080;https=127.0.0.1:8443", "", httpsTarget, "http://127.0.0.1:8443"},
		{"http=127.0.0.1:8080;https=127.0.0.1:8443", "", httpTarget, "http://127.0.0.1:8080"},
		{"socks=127.0.0.1:1080", "", httpsTarget, "socks5://127.0.0.1:1080"},
		{"127.0.0.1:7890", "<local>", localTarget, ""},
		{"127.0.0.1:7890", "<local>", httpTarget, "http://127.0.0.1:7890"},
		{"127.0.0.1:7890", "10.0.0.0/8", cidrTarget, ""},
		{"127.0.0.1:7890", "*.corp.test", subTarget, ""},
		{"127.0.0.1:7890", ".corp.test", subTarget, ""},
		{"", "", httpsTarget, ""},
	} {
		got := winStatic(tc.proxy, tc.bypass, tc.target)
		if (got == nil && tc.want != "") || (got != nil && got.String() != tc.want) {
			t.Errorf("winStatic(%q, %q, %s) = %v, want %q", tc.proxy, tc.bypass, tc.target, got, tc.want)
		}
	}
}

func TestLiveLookup(t *testing.T) {
	u, _ := url.Parse("https://example.com/")
	got, err := Lookup(context.Background(), u)
	if err != nil {
		t.Fatalf("Lookup(%s) returned error: %v", u, err)
	}
	if got != nil && got.Host == "" {
		t.Fatalf("Lookup(%s) returned malformed URL: %v", u, got)
	}
}
