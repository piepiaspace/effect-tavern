package systemproxy

import (
	"context"
	"net/url"
	"runtime"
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
