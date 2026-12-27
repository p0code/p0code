// Package server is p0d's HTTP front: /healthz, the /ws RPC socket, and a proxy that
// forwards every route p0d has not ported to the legacy server.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"p0d/internal/auth"
	"p0d/internal/rpc"
	"p0d/internal/sidecar"
)

// orchestrationProtocolVersion is ORCHESTRATION_PROTOCOL_VERSION in packages/contracts.
const orchestrationProtocolVersion = "2"

var (
	// sessionCheckInterval is how often a silent socket re-checks that its session is still valid.
	sessionCheckInterval = 15 * time.Second
	// requestCheckAge is how old that check may be when a request arrives.
	requestCheckAge = time.Second
	// upstreamIdle is how long a client's legacy socket stays open with nothing in flight.
	upstreamIdle = 30 * time.Second
)

// Config is `p0d serve`'s flags.
type Config struct {
	Home       string
	Host       string
	Port       int
	ReadyFile  string
	Desktop    []*os.File
	Legacy     []string
	LegacyIdle time.Duration
	Version    string
	Logger     *log.Logger
	// DesktopSecretFile enables native desktop sign-in on /oauth/token.
	DesktopSecretFile string
	// Socket, when set, is a filesystem socket to serve on instead of Host and Port.
	Socket string
}

// Server is a running p0d.
type Server struct {
	cfg      Config
	auth     *auth.Authenticator
	legacy   *sidecar.Manager
	registry *rpc.Registry
	listener net.Listener
	http     *http.Server

	desktopSecret   *auth.DesktopSecret
	desktopFailures failureLimiter
	owner           ownerState

	stopJobs context.CancelFunc

	sessionCheckInterval, requestCheckAge time.Duration
}

// Start listens and serves in the background.
func Start(cfg Config) (*Server, error) {
	if cfg.Logger == nil {
		cfg.Logger = log.New(os.Stderr, "p0d: ", log.LstdFlags)
	}
	home, err := filepath.Abs(cfg.Home)
	if err != nil {
		return nil, err
	}
	cfg.Home = home
	var desktopSecret *auth.DesktopSecret
	if cfg.DesktopSecretFile != "" {
		if desktopSecret, err = auth.LoadDesktopSecret(cfg.DesktopSecretFile); err != nil {
			return nil, err
		}
	}
	var listener net.Listener
	if cfg.Socket != "" {
		if cfg.Socket, err = filepath.Abs(cfg.Socket); err == nil {
			listener, err = listenSocket(cfg.Socket)
		}
		// There is no network address to build cookie names from; loopback names them.
		cfg.Host = "127.0.0.1"
	} else {
		listener, err = net.Listen("tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))
	}
	if err != nil {
		return nil, err
	}
	port := 0
	if address, ok := listener.Addr().(*net.TCPAddr); ok {
		port = address.Port
	}
	authenticator, err := auth.New(home)
	if err != nil {
		listener.Close()
		return nil, err
	}
	environmentID, _ := os.ReadFile(filepath.Join(home, "environment-id"))
	authenticator.CookieName, authenticator.LegacyCookieName = auth.CookieName(port, cfg.Host, home, strings.TrimSpace(string(environmentID)))

	s := &Server{cfg: cfg, auth: authenticator, registry: rpc.NewRegistry(), listener: listener, desktopSecret: desktopSecret,
		sessionCheckInterval: sessionCheckInterval, requestCheckAge: requestCheckAge}
	if len(cfg.Legacy) > 0 {
		// The legacy server keeps its state in <base-dir>/userdata.
		if filepath.Base(home) != "userdata" {
			listener.Close()
			return nil, fmt.Errorf("--legacy-server needs --home to be a <base>/userdata folder, got %s", home)
		}
		s.legacy = sidecar.New(cfg.Legacy, filepath.Dir(home), cfg.LegacyIdle)
		s.legacy.Desktop = cfg.Desktop
		s.legacy.Logger = cfg.Logger
		// A pending import or restore replaces the state files while the server starts.
		s.legacy.OnReady = authenticator.ReloadIfReplaced
	}
	registerHandlers(s.registry, s)
	registerSocketHandlers(s.registry, s)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte("ok\n"))
	})
	// Answer locally even when desktop sign-in is disabled. The Node sidecar
	// has its own, unrelated readiness secret.
	mux.HandleFunc("GET /.well-known/t3/desktop-readiness", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		challenge := r.URL.Query().Get("challenge")
		if desktopSecret == nil || challenge == "" || len(challenge) > 128 {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte(desktopSecret.ReadinessProof(challenge)))
	})
	mux.HandleFunc("GET /ws", s.serveWS)
	if desktopSecret != nil {
		mux.HandleFunc("POST /oauth/token", s.serveToken)
	}
	mux.HandleFunc("/", s.serveProxy)
	var handler http.Handler = mux
	if cfg.Socket != "" {
		handler = asOwner(mux)
	}
	s.http = &http.Server{Handler: handler, ReadHeaderTimeout: 30 * time.Second}
	go s.http.Serve(listener)
	jobs, stopJobs := context.WithCancel(context.Background())
	s.stopJobs = stopJobs
	go s.pruneReplayMarkers(jobs)

	if cfg.ReadyFile != "" {
		if err := writeReadyFile(cfg.ReadyFile, port, s.URL(), cfg.Socket, cfg.Version); err != nil {
			s.Close()
			return nil, err
		}
	}
	return s, nil
}

// Port is the bound port, or 0 in socket mode.
func (s *Server) Port() int {
	if address, ok := s.listener.Addr().(*net.TCPAddr); ok {
		return address.Port
	}
	return 0
}

// URL is a URL a local client can reach, or "" in socket mode.
func (s *Server) URL() string {
	if s.cfg.Socket != "" {
		return ""
	}
	host := s.cfg.Host
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(s.Port()))
}

// Legacy is the sidecar manager, or nil.
func (s *Server) Legacy() *sidecar.Manager { return s.legacy }

// Registry is where ported RPC methods live.
func (s *Server) Registry() *rpc.Registry { return s.registry }

// Close stops serving and stops the sidecar.
func (s *Server) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := s.http.Shutdown(ctx)
	if errors.Is(err, context.DeadlineExceeded) {
		err = s.http.Close()
	}
	s.closeAssets()
	if s.legacy != nil {
		s.legacy.Stop()
	}
	s.stopJobs()
	s.auth.Close()
	if s.cfg.ReadyFile != "" {
		data, err := os.ReadFile(s.cfg.ReadyFile)
		var ready struct {
			Pid int    `json:"pid"`
			URL string `json:"url"`
		}
		if err == nil && json.Unmarshal(data, &ready) == nil && ready.Pid == os.Getpid() && ready.URL == s.URL() {
			os.Remove(s.cfg.ReadyFile)
		}
	}
	return err
}

// Address is where p0d listens, for the log.
func (s *Server) Address() string {
	if s.cfg.Socket != "" {
		return s.cfg.Socket
	}
	return s.URL()
}

// writeReadyFile records the version so an updated app can tell this p0d is older than itself.
func writeReadyFile(path string, port int, url, socket, version string) error {
	ready := map[string]any{"pid": os.Getpid(), "port": port, "url": url, "version": version}
	if socket != "" {
		ready["socket"] = socket
	}
	data, _ := json.Marshal(ready)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

// writeAuthError mirrors EnvironmentAuthInvalidError / EnvironmentInternalError bodies.
func writeAuthError(w http.ResponseWriter, err *auth.Error) {
	if err.Internal {
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"_tag": "EnvironmentInternalError", "code": "internal_error", "reason": "internal_error", "traceId": auth.TraceID(),
		})
		return
	}
	body := map[string]string{"_tag": "EnvironmentAuthInvalidError", "code": "auth_invalid", "reason": err.Reason, "traceId": auth.TraceID()}
	if err.DpopFailureReason != "" {
		body["dpopFailureReason"] = err.DpopFailureReason
	}
	writeJSON(w, http.StatusUnauthorized, body)
}

// whileMigrated wakes the legacy server, whose startup migrations create or upgrade
// statev2.sqlite, and runs again while holding it up. It answers before it listens, so the
// schema is current by the time Acquire returns. Without a legacy server, or when it fails
// to start, again does not run and the caller keeps its first error.
func (s *Server) whileMigrated(ctx context.Context, again func()) {
	if s.legacy == nil {
		return
	}
	_, release, err := s.legacy.Acquire(ctx)
	if err != nil {
		s.cfg.Logger.Printf("legacy server did not start to migrate the state database: %v", err)
		return
	}
	defer release()
	again()
}

// authenticate runs check and, when the state database is not migrated yet (a home that
// predates a column p0d reads, or a brand-new one), checks again after the legacy server has
// migrated it. A check that fails before it reads a session repeats nothing visible.
func (s *Server) authenticate(r *http.Request, check func() (*auth.Session, *auth.Error)) (*auth.Session, *auth.Error) {
	session, err := check()
	if err != nil && err.Uninitialized {
		s.whileMigrated(r.Context(), func() { session, err = check() })
	}
	return session, err
}

func (s *Server) serveWS(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if query.Get("orchestrationProtocol") != orchestrationProtocolVersion {
		writeJSON(w, http.StatusUpgradeRequired, map[string]any{
			"code":                         "orchestration_protocol_incompatible",
			"message":                      "Update this client to one that supports orchestration protocol " + orchestrationProtocolVersion + ".",
			"orchestrationProtocolVersion": 2,
		})
		return
	}
	var session *auth.Session
	var authErr *auth.Error
	if fromSocket(r) && !s.auth.HasCredential(r) {
		session, authErr = s.ownerSession(r.Context())
	} else {
		session, authErr = s.authenticate(r, func() (*auth.Session, *auth.Error) { return s.auth.AuthenticateWebSocket(r, "rpc") })
	}
	if authErr != nil {
		writeAuthError(w, authErr)
		return
	}
	// Like the legacy server: deflate with context takeover, except for the desktop's
	// own same-machine session. Origins were checked with the credential.
	compression := websocket.CompressionContextTakeover
	if session.Subject == "desktop-bootstrap" {
		compression = websocket.CompressionDisabled
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: compression})
	if err != nil {
		return
	}
	defer ws.CloseNow()

	var dial rpc.Dialer
	if s.legacy != nil {
		dial = s.upstreamDialer(r, session)
	}
	identity := &rpc.Identity{SessionID: session.SessionID, Subject: session.Subject, Scopes: session.Scopes}
	conn := rpc.NewConn(ws, identity, s.registry, dial, query.Has("frameParts"))
	conn.UpstreamIdle = upstreamIdle
	live := s.auth.WatchSession(session)
	conn.Authorized = func() bool {
		ok, _ := s.sessionValid(live, s.requestCheckAge)
		return ok
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go s.watchSession(ctx, conn, live)
	conn.Serve(ctx)
}

// sessionValid logs a failed check; the next one decides again.
func (s *Server) sessionValid(live *auth.SocketSession, maxAge time.Duration) (ok bool, expires time.Time) {
	ok, expires, err := live.Valid(maxAge)
	if err != nil {
		s.cfg.Logger.Printf("session check failed: %v", err)
	}
	return ok, expires
}

// watchSession ends a socket that sends nothing: at its session's expiry, or at the first check
// after a revocation.
func (s *Server) watchSession(ctx context.Context, conn *rpc.Conn, live *auth.SocketSession) {
	for {
		ok, expires := s.sessionValid(live, 0)
		if !ok {
			conn.Close(rpc.SessionEnded)
			return
		}
		wait := s.sessionCheckInterval
		if left := expires.Sub(s.auth.Now()); left > 0 {
			wait = min(wait, left)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (s *Server) pruneReplayMarkers(ctx context.Context) {
	for {
		if err := s.auth.PruneReplayMarkers(); err != nil {
			s.cfg.Logger.Printf("could not prune replay markers: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Hour):
		}
	}
}

// upstreamDialer opens the client's socket to the legacy server, carrying the
// client's query (minus credentials and framing) and its verified session.
func (s *Server) upstreamDialer(r *http.Request, session *auth.Session) rpc.Dialer {
	query := r.URL.Query()
	for _, key := range []string{"wsTicket", "dpop", "frameParts"} {
		query.Del(key)
	}
	header := http.Header{}
	for _, key := range []string{"User-Agent", "Origin"} {
		if v := r.Header.Get(key); v != "" {
			header.Set(key, v)
		}
	}
	header.Set("X-Forwarded-For", clientIP(r))
	header.Set(sidecar.SessionHeader, session.SessionID)
	host := r.Host
	return func(ctx context.Context) (*websocket.Conn, func(), error) {
		endpoint, release, err := s.legacy.Acquire(ctx)
		if err != nil {
			return nil, nil, err
		}
		header := header.Clone()
		header.Set(sidecar.TokenHeader, endpoint.Token)
		u := url.URL{Scheme: "ws", Host: endpoint.Addr, Path: "/ws", RawQuery: query.Encode()}
		ws, res, err := websocket.Dial(ctx, u.String(), &websocket.DialOptions{HTTPHeader: header, HTTPClient: sidecar.NoRedirect, Host: host})
		if err != nil {
			release()
			if res != nil {
				return nil, nil, fmt.Errorf("legacy server refused the socket: %s", res.Status)
			}
			return nil, nil, err
		}
		return ws, release, nil
	}
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// serveProxy forwards any route p0d has not ported. A request whose credential p0d
// verifies reaches the legacy server as that session (credentials stripped, internal
// token added). Anything else goes through untouched and the legacy server applies its
// own checks, which keeps pairing, OAuth, MCP and token renewal working.
func (s *Server) serveProxy(w http.ResponseWriter, r *http.Request) {
	deleteInternalHeaders(r.Header)
	if s.legacy == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"code": "not_found", "message": "p0d has no legacy server for this route."})
		return
	}
	var session *auth.Session
	// A ticket is good only for the routes that take one, which the legacy server knows: vouching
	// for its whole session here would open every other route to it.
	if s.auth.HasCredential(r) && !r.URL.Query().Has("wsTicket") {
		var err *auth.Error
		session, err = s.authenticate(r, func() (*auth.Session, *auth.Error) { return s.auth.AuthenticateRequest(r) })
		if err != nil && err.Internal {
			writeAuthError(w, err)
			return
		}
	} else if fromSocket(r) {
		var err *auth.Error
		if session, err = s.ownerSession(r.Context()); err != nil {
			writeAuthError(w, err)
			return
		}
	}
	s.forward(w, r, session)
}

func deleteInternalHeaders(h http.Header) {
	for key := range h {
		if strings.HasPrefix(strings.ToLower(key), "x-p0d-") {
			h.Del(key)
		}
	}
}

// forward proxies r to the legacy server, as session when there is one.
func (s *Server) forward(w http.ResponseWriter, r *http.Request, session *auth.Session) {
	endpoint, release, err := s.legacy.Acquire(r.Context())
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"code": "legacy_unavailable", "message": err.Error()})
		return
	}
	defer release()
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(&url.URL{Scheme: "http", Host: endpoint.Addr})
			pr.Out.Host = pr.In.Host
			pr.SetXForwarded()
			if pr.In.TLS == nil {
				pr.Out.Header.Set("X-Forwarded-Proto", pr.In.Header.Get("X-Forwarded-Proto"))
				if pr.Out.Header.Get("X-Forwarded-Proto") == "" {
					pr.Out.Header.Del("X-Forwarded-Proto")
				}
			}
			if session != nil {
				stripCredentials(pr.Out, s.auth)
				pr.Out.Header.Set(sidecar.TokenHeader, endpoint.Token)
				pr.Out.Header.Set(sidecar.SessionHeader, session.SessionID)
			}
		},
		ModifyResponse: func(res *http.Response) error {
			renameSessionCookies(res.Header, s.auth.CookieName)
			return nil
		},
		FlushInterval: -1,
	}
	proxy.ServeHTTP(w, r)
}

func stripCredentials(r *http.Request, a *auth.Authenticator) {
	// A DPoP header without DPoP authorization belongs to the route (e.g. /oauth/token), not the session.
	scheme, _, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	switch strings.ToLower(scheme) {
	case "dpop":
		r.Header.Del("DPoP")
		r.Header.Del("Authorization")
	case "bearer":
		r.Header.Del("Authorization")
	}
	var kept []string
	for _, c := range r.Cookies() {
		if c.Name != a.CookieName && c.Name != "__Host-"+a.CookieName && c.Name != a.LegacyCookieName {
			kept = append(kept, c.String())
		}
	}
	r.Header.Del("Cookie")
	if len(kept) > 0 {
		r.Header.Set("Cookie", strings.Join(kept, "; "))
	}
	q := r.URL.Query()
	if q.Has("wsTicket") || q.Has("dpop") {
		q.Del("wsTicket")
		q.Del("dpop")
		r.URL.RawQuery = q.Encode()
	}
}

// renameSessionCookies gives session cookies the legacy server sets p0d's cookie name:
// its own name embeds its private loopback port, which changes every time it starts.
func renameSessionCookies(h http.Header, name string) {
	cookies := h.Values("Set-Cookie")
	if len(cookies) == 0 {
		return
	}
	h.Del("Set-Cookie")
	for _, c := range cookies {
		// Over HTTPS the legacy server adds the __Host- prefix.
		bare := strings.TrimPrefix(c, "__Host-")
		if cookieName, rest, ok := strings.Cut(bare, "="); ok && strings.HasPrefix(cookieName, "t3_session_") {
			c = strings.TrimSuffix(c, bare) + name + "=" + rest
		}
		h.Add("Set-Cookie", c)
	}
}
