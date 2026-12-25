package server

// Socket mode serves p0d on a filesystem socket instead of a network port. Only the user
// who owns the socket's folder can connect, so that is the sign-in: a request with no
// credential of its own acts as this machine's owner.

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"p0d/internal/auth"
	"p0d/internal/rpc"
)

const assetsPrefix = "/api/assets/"

type ownerKey struct{}

// ownerState is the session socket requests act as, and the asset listener.
type ownerState struct {
	mu      sync.Mutex
	session *auth.Session

	assetsMu  sync.Mutex
	assets    *http.Server
	assetsURL string
}

// asOwner marks requests that arrived over the socket. A socket peer has no address, so it
// is given the loopback one that the code downstream expects.
func asOwner(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(context.WithValue(r.Context(), ownerKey{}, true))
		r.RemoteAddr = "127.0.0.1:0"
		next.ServeHTTP(w, r)
	})
}

func fromSocket(r *http.Request) bool {
	owner, _ := r.Context().Value(ownerKey{}).(bool)
	return owner
}

// ownerSession returns the session for socket requests, issuing one on first use and again
// if it was revoked or expired. The legacy server only accepts sessions it can look up.
func (s *Server) ownerSession(ctx context.Context) (*auth.Session, *auth.Error) {
	s.owner.mu.Lock()
	defer s.owner.mu.Unlock()
	if s.owner.session != nil {
		ok, _, err := s.auth.WatchSession(s.owner.session).Valid(0)
		if err != nil {
			s.cfg.Logger.Printf("session check failed: %v", err)
		}
		if ok {
			return s.owner.session, nil
		}
		s.owner.session = nil
	}
	client := auth.ClientMetadata{Label: "Local app", IPAddress: "127.0.0.1", DeviceType: "desktop"}
	issued, err := s.auth.IssueDesktopSession(client)
	if auth.IsStateUninitialized(err) {
		s.whileMigrated(ctx, func() { issued, err = s.auth.IssueDesktopSession(client) })
	}
	if err != nil {
		s.cfg.Logger.Printf("local session issuance failed: %v", err)
		return nil, &auth.Error{Reason: "internal_error", Diagnostic: err.Error(), Internal: true}
	}
	s.owner.session = &auth.Session{
		SessionID: issued.SessionID, Subject: auth.DesktopSubject, Method: "bearer-access-token", Scopes: issued.Scopes,
	}
	return s.owner.session, nil
}

// assetsURL is an HTTP address for the signed asset URLs, for a webview or browser, which
// cannot open a socket file. In socket mode the loopback listener opens on first request
// and serves nothing else, with no session: the token in each URL is the only credential.
func (s *Server) assetsURL() (string, error) {
	if s.cfg.Socket == "" {
		return s.URL(), nil
	}
	s.owner.assetsMu.Lock()
	defer s.owner.assetsMu.Unlock()
	if s.owner.assetsURL != "" {
		return s.owner.assetsURL, nil
	}
	if s.legacy == nil {
		return "", errors.New("p0d has no legacy server to serve assets")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	s.owner.assets = &http.Server{
		Handler:           http.HandlerFunc(s.serveAsset),
		ReadHeaderTimeout: 30 * time.Second,
		ErrorLog:          log.New(s.cfg.Logger.Writer(), "p0d: assets: ", log.LstdFlags),
	}
	go s.owner.assets.Serve(listener)
	s.owner.assetsURL = (&url.URL{Scheme: "http", Host: listener.Addr().String()}).String()
	return s.owner.assetsURL, nil
}

func (s *Server) serveAsset(w http.ResponseWriter, r *http.Request) {
	if (r.Method != http.MethodGet && r.Method != http.MethodHead) || !isAssetPath(r.URL.Path) {
		http.NotFound(w, r)
		return
	}
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	r.Header.Del("DPoP")
	deleteInternalHeaders(r.Header)
	s.forward(w, r, nil)
}

// isAssetPath refuses anything that could resolve to another route further along.
func isAssetPath(path string) bool {
	if !strings.HasPrefix(path, assetsPrefix) {
		return false
	}
	for _, part := range strings.Split(strings.ReplaceAll(path, "\\", "/"), "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

func (s *Server) closeAssets() {
	s.owner.assetsMu.Lock()
	defer s.owner.assetsMu.Unlock()
	if s.owner.assets != nil {
		s.owner.assets.Close()
	}
}

func registerSocketHandlers(reg *rpc.Registry, s *Server) {
	// p0d.assetsUrl is p0d's own: success { url }.
	reg.Unary("p0d.assetsUrl", "orchestration:read", func(ctx context.Context, call *rpc.Call) (any, error) {
		base, err := s.assetsURL()
		if err != nil {
			return nil, err
		}
		return map[string]string{"url": base}, nil
	})
}
