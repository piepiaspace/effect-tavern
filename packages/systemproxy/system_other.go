//go:build !windows && !(darwin && !ios && (amd64 || arm64)) && !(linux && !android && (amd64 || arm64))

package systemproxy

import "net/url"

func systemLookup(*url.URL) (*url.URL, error) { return nil, nil }
