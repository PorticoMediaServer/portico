package decoder

import (
	"context"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// outputPath and outputName constrain live HLS PUT paths inside the sandbox proxy.
var (
	outputPath = regexp.MustCompile(`^/output/[a-f0-9]{64}/$`)
	outputName = regexp.MustCompile(`^(index\.m3u8|segment-[0-9]{9}\.ts)(\.tmp)?$`)
)

// proxyHandler is the sandbox's only way out: to the already-authorized
// numeric loopback gateway. Everything is GET or HEAD, except that a live HLS
// job (output != "") may PUT its playlist and segments to its own reserved
// output path, a single file name under it, with no query. The gateway still
// checks the grant and the path on every request.
func proxyHandler(target *url.URL, transport http.RoundTripper, output string) http.Handler {
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(target)
		r.Out.Host = target.Host
		r.Out.Header.Del("Forwarded")
		r.Out.Header.Del("X-Forwarded-For")
	}, Transport: transport, FlushInterval: -1, ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(w, "input unavailable", http.StatusBadGateway)
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == "GET" || r.Method == "HEAD":
		case r.Method == "PUT" && outputAllowed(output, r.URL):
			// FFmpeg can close the connection after sending the body, before
			// the gateway has finished receiving it. Finish forwarding the PUT
			// within a deadline even if the decoder no longer needs the reply.
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 15*time.Second)
			defer cancel()
			r = r.WithContext(ctx)
		default:
			http.Error(w, "method unavailable", 405)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

func outputAllowed(output string, u *url.URL) bool {
	if output == "" || !outputPath.MatchString(output) || u.RawQuery != "" || u.ForceQuery || u.RawPath != "" {
		return false
	}
	name, ok := strings.CutPrefix(u.Path, output)
	return ok && outputName.MatchString(name)
}
