// Package systemproxy queries desktop settings independently of proxy environment variables.
package systemproxy

import (
	"context"
	"net/url"
	"runtime"
	"sync"
	"time"
)

const cacheTTL = 30 * time.Second
const maxCacheEntries = 128

type cacheEntry struct {
	until time.Time
	proxy *url.URL
	err   error
}

var (
	cacheMu  sync.Mutex
	cache    = map[string]cacheEntry{}
	lookupFn = lookupUncached
)

type lazy[T any] struct {
	once sync.Once
	v    T
}

func (l *lazy[T]) get(f func() T) T {
	l.once.Do(func() { l.v = f() })
	return l.v
}

func cloneURL(u *url.URL) *url.URL {
	if u == nil {
		return nil
	}
	copy := *u
	return &copy
}

func cacheKey(goos string, target *url.URL) string {
	if target == nil {
		return ""
	}
	if goos == "darwin" {
		return target.Scheme + "://" + target.Host
	}
	return target.String()
}

func Lookup(ctx context.Context, target *url.URL) (*url.URL, error) {
	key := cacheKey(runtime.GOOS, target)
	now := time.Now()
	cacheMu.Lock()
	if entry, ok := cache[key]; ok && now.Before(entry.until) {
		cacheMu.Unlock()
		return cloneURL(entry.proxy), entry.err
	}
	cacheMu.Unlock()

	proxy, err := lookupFn(ctx, target)
	if ctx.Err() == nil {
		cacheMu.Lock()
		if len(cache) >= maxCacheEntries {
			clear(cache)
		}
		cache[key] = cacheEntry{
			until: time.Now().Add(cacheTTL),
			proxy: cloneURL(proxy),
			err:   err,
		}
		cacheMu.Unlock()
	}
	return proxy, err
}

func lookupUncached(_ context.Context, target *url.URL) (*url.URL, error) {
	if target == nil {
		return nil, nil
	}
	return systemLookup(target), nil
}
