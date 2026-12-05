// Package systemproxy queries desktop settings independently of proxy environment variables.
package systemproxy

import (
	"context"
	_ "embed"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

//go:embed macos.jxa
var mac string

//go:embed windows.ps1
var windows string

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

func lookupUncached(ctx context.Context, target *url.URL) (*url.URL, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", mac, target.String())
	case "windows":
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", windows)
		cmd.Env = append(os.Environ(), "TAVERN_PROXY_TARGET="+target.String())
	case "linux":
		cmd = exec.CommandContext(ctx, "gdbus", "call", "--session", "--dest", "org.freedesktop.portal.Desktop", "--object-path", "/org/freedesktop/portal/desktop", "--method", "org.freedesktop.portal.ProxyResolver.Lookup", target.String())
	default:
		return nil, nil
	}
	out, err := cmd.Output()
	if err != nil {
		return nil, nil
	}
	raw := strings.TrimSpace(string(out))
	if runtime.GOOS == "linux" {
		// gdbus prints a GVariant tuple containing an ordered array of URIs.
		_, rest, ok := strings.Cut(raw, "'")
		if !ok {
			return nil, fmt.Errorf("system proxy resolver returned no route")
		}
		raw, _, _ = strings.Cut(rest, "'")
	}
	if raw == "" || raw == "direct://" {
		return nil, nil
	}
	if raw == "pac" {
		return nil, fmt.Errorf("automatic proxy settings require a manual proxy address in Tavern")
	}
	return url.Parse(raw)
}
