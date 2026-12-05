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
const lookupTimeout = 5 * time.Second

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

func cacheKey(_ string, target *url.URL) string {
	if target == nil {
		return ""
	}
	// All desktop platforms (including darwin PAC evaluation) can route differently by path.
	return target.String()
}

func Lookup(ctx context.Context, target *url.URL) (*url.URL, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	key := cacheKey(runtime.GOOS, target)
	now := time.Now()
	cacheMu.Lock()
	if entry, ok := cache[key]; ok && now.Before(entry.until) {
		cacheMu.Unlock()
		return cloneURL(entry.proxy), entry.err
	}
	cacheMu.Unlock()

	lookupCtx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()

	type lookupResult struct {
		proxy *url.URL
		err   error
	}
	ch := make(chan lookupResult, 1)
	go func() {
		p, err := lookupFn(lookupCtx, target)
		ch <- lookupResult{proxy: p, err: err}
	}()

	select {
	case <-lookupCtx.Done():
		return nil, lookupCtx.Err()
	case res := <-ch:
		if lookupCtx.Err() == nil {
			cacheMu.Lock()
			if len(cache) >= maxCacheEntries {
				clear(cache)
			}
			cache[key] = cacheEntry{
				until: time.Now().Add(cacheTTL),
				proxy: cloneURL(res.proxy),
				err:   res.err,
			}
			cacheMu.Unlock()
		}
		return res.proxy, res.err
	}
}

func lookupUncached(_ context.Context, target *url.URL) (*url.URL, error) {
	if target == nil {
		return nil, nil
	}
	return systemLookup(target)
}
