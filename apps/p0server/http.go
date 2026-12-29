package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const cookieName = "__Host-p0s"
const appPath = "/api/deploy/docker/apps"
const addStorageRoute = "POST " + appPath + "/{name}/storage"

//go:embed all:web/dist
var web embed.FS

type rateLimit struct {
	mu    sync.Mutex
	since time.Time
	count map[string]int
}

func (l *rateLimit) allow(client string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if time.Since(l.since) >= time.Minute {
		l.since = time.Now()
		l.count = map[string]int{}
	}
	if l.count[client] >= 20 {
		return false
	}
	// Codes are too long to guess, so starting over is a safe way to bound memory.
	if len(l.count) >= 4096 {
		clear(l.count)
	}
	l.count[client]++
	return true
}

// Caddy overwrites X-Real-IP on the panel route. Other callers are on this machine and share
// one allowance. One IPv6 subscriber controls a whole /64.
func clientAddress(r *http.Request) string {
	ip, err := netip.ParseAddr(r.Header.Get("X-Real-IP"))
	if err != nil {
		return ""
	}
	if ip = ip.Unmap(); ip.Is6() {
		network, _ := ip.WithZone("").Prefix(64)
		return network.String()
	}
	return ip.String()
}

func secret() string {
	var bytes [32]byte
	_, _ = rand.Read(bytes[:])
	return hex.EncodeToString(bytes[:])
}

func newCode() string {
	const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
	var entropy [12]byte
	_, _ = rand.Read(entropy[:])
	var code strings.Builder
	for i, b := range entropy {
		if i > 0 && i%4 == 0 {
			code.WriteByte('-')
		}
		code.WriteByte(alphabet[int(b)%len(alphabet)])
	}
	return code.String()
}

func issue(st *state, label string, session bool) (credential, string) {
	token := "p0s_" + secret()
	c := credential{ID: secret()[:16], Label: label, Hash: digest(token), Session: session}
	if session {
		c.Expires = time.Now().Add(24 * time.Hour)
	}
	active := st.Tokens[:0]
	for _, existing := range st.Tokens {
		if existing.Expires.IsZero() || time.Now().Before(existing.Expires) {
			active = append(active, existing)
		}
	}
	st.Tokens = append(active, c)
	return c, token
}

// Issues a token that belongs to the administrator who asked for it, so that
// revokeAdmins ends it with their access. Pair-code sessions have no identity.
func issueFor(st *state, owner credential, label string) (credential, string) {
	c, token := issue(st, label, false)
	last := &st.Tokens[len(st.Tokens)-1]
	last.Email, last.Username = owner.Email, owner.Username
	return c, token
}

func matches(hash, candidate string) bool {
	return subtle.ConstantTimeCompare([]byte(hash), []byte(candidate)) == 1
}

func exactOrigin(r *http.Request, c config) bool {
	origin := c.url(c.Admin)
	if origin == "" || !c.TLS {
		return false
	}
	return r.Host == strings.TrimPrefix(origin, "https://") && len(r.Header.Values("Origin")) == 1 && r.Header.Get("Origin") == origin
}

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return errors.New("invalid JSON request")
	}
	if err := d.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return errors.New("invalid JSON request")
	}
	return nil
}

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func apiError(w http.ResponseWriter, status int, reason string, err error) {
	body := map[string]string{"_tag": "DockerDeployError", "reason": reason, "message": err.Error()}
	var startup *startupError
	if errors.As(err, &startup) && startup.output != "" {
		body["output"] = startup.output
	}
	respond(w, status, body)
}

func (s service) pair(w http.ResponseWriter, r *http.Request, browser bool) {
	var body struct {
		Code string `json:"code"`
	}
	if err := decode(w, r, &body); err != nil {
		apiError(w, 400, "invalid", err)
		return
	}
	hash := digest(strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(body.Code), "-", "")))
	var token string
	var c credential
	status := 500
	err := s.store.access(func(st *state) error {
		if browser && !exactOrigin(r, st.Config) {
			status = 403
			return errors.New("invalid origin")
		}
		// Requests from a browser may exchange codes only through the session endpoint.
		if !browser && r.Header.Get("Origin") != "" {
			status = 403
			return errors.New("use browser login")
		}
		// Portal links grant deploy credentials only. Consume under the state lock,
		// before returning a token, so concurrent exchanges cannot both succeed.
		if !browser {
			now := time.Now()
			for i := range st.Tokens {
				session := &st.Tokens[i]
				if !session.Session || !matches(session.DeployPairHash, hash) || !now.Before(session.DeployPairExpires) || (!session.Expires.IsZero() && !now.Before(session.Expires)) {
					continue
				}
				session.DeployPairHash = ""
				session.DeployPairExpires = time.Time{}
				c, token = issueFor(st, *session, "p0code deploy")
				return s.store.save(st)
			}
		}
		index := -1
		for i, code := range st.Codes {
			matched := matches(code.Hash, hash)
			if matched && time.Now().Before(code.Expires) {
				index = i
			}
		}
		if index < 0 {
			status = 401
			return errors.New("invalid or expired code")
		}
		st.Codes = append(st.Codes[:index], st.Codes[index+1:]...)
		c, token = issue(st, "paired", browser)
		return s.store.save(st)
	})
	if err != nil {
		apiError(w, status, "failed", err)
		return
	}
	if browser {
		portalCookie(w, token, c.Expires)
		respond(w, 200, map[string]bool{"ok": true})
	} else {
		respond(w, 200, map[string]string{"token": token})
	}
}

func portalCookie(w http.ResponseWriter, token string, expires time.Time) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode, Expires: expires})
}

func authorized(r *http.Request, st *state) (bool, bool) {
	authorization := r.Header.Get("Authorization")
	session := authorization == ""
	var token string
	if session {
		cookie, err := r.Cookie(cookieName)
		if err != nil || !st.Config.TLS || st.Config.Admin == "" || r.Host != st.Config.Admin+"."+st.Config.BaseDomain {
			return false, true
		}
		token = cookie.Value
	} else {
		var ok bool
		token, ok = strings.CutPrefix(authorization, "Bearer ")
		if !ok {
			return false, false
		}
	}
	hash := digest(token)
	valid := false
	for _, c := range st.Tokens {
		match := matches(c.Hash, hash)
		valid = valid || (match && c.Session == session && (c.Expires.IsZero() || time.Now().Before(c.Expires)))
	}
	return valid, session
}

// Rejects anonymous requests before they can queue for the deployment lock. Callers check
// again under the lock, where the answer is final.
func (s service) mayWait(w http.ResponseWriter, r *http.Request) bool {
	st, err := s.store.read()
	if err != nil {
		apiError(w, 500, "failed", errors.New("could not read state"))
		return false
	}
	if valid, _ := authorized(r, &st); !valid {
		apiError(w, 401, "failed", errors.New("authentication required"))
		return false
	}
	return true
}

// The signed-in administrator's session, once authorized has accepted the request.
func (st *state) session(r *http.Request) *credential {
	hash := digest(cookieValue(r, cookieName))
	for i := range st.Tokens {
		if c := &st.Tokens[i]; c.Session && matches(c.Hash, hash) {
			return c
		}
	}
	return nil
}

func (s service) handler() http.Handler {
	if s.builds == nil {
		s.builds = newBuilds()
	}
	if err := s.builds.initialize(s.store); err != nil {
		fmt.Fprintln(os.Stderr, "p0s: load build history:", err)
	}
	mux := http.NewServeMux()
	limit := new(rateLimit)
	s.registerSignIn(mux)
	s.registerMcp(mux)
	s.registerBuild(mux)
	s.registerServerUpdate(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { respond(w, 200, map[string]string{"status": "ok"}) })
	for _, path := range []string{"/api/auth/pair", "/api/auth/login"} {
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			if !limit.allow(clientAddress(r)) {
				w.Header().Set("Retry-After", "60")
				apiError(w, 429, "failed", errors.New("too many pairing attempts"))
				return
			}
			s.pair(w, r, path == "/api/auth/login")
		})
	}
	s.registerPortal(mux)
	s.registerDatabases(mux)
	s.registerPorts(mux)
	for _, route := range []string{
		"GET " + appPath, "POST " + appPath, "GET " + appPath + "/{name}",
		"GET " + appPath + "/{name}/logs", "GET " + appPath + "/{name}/domains",
		"POST " + appPath + "/{name}/actions", addStorageRoute,
	} {
		mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
			handled := false
			access := s.store.access
			if r.Method == http.MethodGet {
				access = s.store.snapshot
			} else if !s.mayWait(w, r) {
				return
			}
			err := access(func(st *state) error {
				valid, cookie := authorized(r, st)
				handled = true
				if !valid {
					apiError(w, 401, "failed", errors.New("authentication required"))
					return nil
				}
				if cookie && r.Method != http.MethodGet && !exactOrigin(r, st.Config) {
					apiError(w, 403, "failed", errors.New("invalid origin"))
					return nil
				}
				duration := 30 * time.Second
				if r.Method == http.MethodPost {
					duration = 5 * time.Minute
				}
				ctx, cancel := context.WithTimeout(r.Context(), duration)
				defer cancel()
				value, err := s.apps(ctx, w, r, st, cookie)
				if err == nil {
					respond(w, 200, value)
					return nil
				}
				switch {
				case errors.Is(err, errMissing):
					apiError(w, 404, "not-found", err)
				case errors.Is(err, errConflict), errors.Is(err, errDomainConflict), errors.Is(err, errReserved), errors.Is(err, errPortConflict):
					apiError(w, 409, "invalid", err)
				default:
					apiError(w, 400, "failed", err)
				}
				return nil
			})
			if err != nil && !handled {
				apiError(w, 500, "failed", err)
			}
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		mux.ServeHTTP(w, r)
	})
}

type appView struct {
	OOMKilled     bool      `json:"oomKilled,omitempty"`
	RequireSignIn bool      `json:"requireSignIn"`
	Name          string    `json:"name"`
	ContainerID   string    `json:"containerId"`
	Image         string    `json:"image"`
	SourceKind    string    `json:"sourceKind"`
	State         string    `json:"state"`
	Health        string    `json:"health"`
	RestartCount  int       `json:"restartCount"`
	DeployedAt    time.Time `json:"deployedAt"`
	Port          *int      `json:"port"`
	LocalURL      *string   `json:"localUrl"`
	CanRollback   bool      `json:"canRollback"`
	Domains       []string  `json:"domains,omitempty"`
	Storage       []string  `json:"storage"`
	// Custom domains answer only connections from Cloudflare's network.
	CloudflareOnly bool         `json:"cloudflareOnly,omitempty"`
	Subdomain      string       `json:"subdomain"`
	URL            string       `json:"url"`
	PublicPorts    []publicPort `json:"publicPorts,omitempty"`
	Database       string       `json:"database,omitempty"` // name only
}

type engineView struct {
	Enabled   bool    `json:"enabled"`
	Available bool    `json:"available"`
	Version   *string `json:"version"`
	Message   *string `json:"message"`
}

type appListView struct {
	Engine engineView `json:"engine"`
	Apps   []appView  `json:"apps"`
}

type healthCheckView struct {
	ExitCode int    `json:"exitCode"`
	Output   string `json:"output"`
	At       string `json:"at"`
}

type appDetailView struct {
	App          appView           `json:"app"`
	HealthChecks []healthCheckView `json:"healthChecks"`
	Usage        any               `json:"usage"`
	ExitCode     any               `json:"exitCode"`
	Error        any               `json:"error"`
	History      []event           `json:"history"`
}

func view(st *state, name string, a app, c container) appView {
	v := appView{OOMKilled: c.State.OOMKilled, Domains: a.Domains, CloudflareOnly: a.CloudflareOnly, RequireSignIn: a.SignInKey != "", Name: name, ContainerID: a.ID, Image: a.Current.Image, SourceKind: "image", State: c.State.Status, Health: "none", RestartCount: c.RestartCount, DeployedAt: a.Current.At, CanRollback: a.Previous != nil, Subdomain: a.Subdomain, URL: st.Config.url(a.Subdomain), Database: a.Database, PublicPorts: a.PublicPorts}
	v.Storage = append([]string{}, a.Storage...)
	if v.State == "" {
		v.State = "dead"
	}
	if c.State.Health != nil {
		v.Health = c.State.Health.Status
	}
	if a.Current.Port != 0 {
		v.Port = &a.Current.Port
	}
	if p := c.port(a.Current.Port); c.State.Status == "running" && p != 0 {
		url := fmt.Sprintf("http://127.0.0.1:%d", p)
		v.LocalURL = &url
	}
	return v
}

func (s service) apps(ctx context.Context, w http.ResponseWriter, r *http.Request, st *state, signedIn bool) (any, error) {
	name := r.PathValue("name")
	if name == "" {
		if r.Method == http.MethodPost {
			var input deployInput
			if err := decode(w, r, &input); err != nil {
				return nil, err
			}
			if err := s.deploy(ctx, st, input); err != nil {
				return nil, err
			}
			a := st.Apps[input.Name]
			c, _ := s.docker.inspect(ctx, input.Name, a.ID)
			return view(st, input.Name, a, c), nil
		}
		return s.appList(ctx, st)
	}
	a, ok := st.Apps[name]
	if !ok {
		return nil, errMissing
	}
	if r.Pattern == addStorageRoute {
		var body struct {
			Path string `json:"path"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		return s.addAppStorage(ctx, st, name, body.Path)
	}
	if r.Method == http.MethodPost {
		var body struct {
			Domain         string  `json:"domain"`
			Action         string  `json:"action"`
			RequireSignIn  *bool   `json:"requireSignIn"`
			CloudflareOnly *bool   `json:"cloudflareOnly"`
			Database       *string `json:"database"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Action == "add-domain" || body.Action == "remove-domain" || body.Action == "cloudflare-only" {
			input := domainsInput{Name: name}
			switch body.Action {
			case "add-domain":
				input.Add = &body.Domain
			case "remove-domain":
				input.Remove = &body.Domain
			default:
				if body.CloudflareOnly == nil {
					return nil, errors.New("cloudflareOnly is required")
				}
				input.CloudflareOnly = body.CloudflareOnly
			}
			if err := s.setDomains(ctx, st, input, signedIn); err != nil {
				return nil, err
			}
		} else if body.Action == "sign-in" {
			if body.RequireSignIn == nil {
				return nil, errors.New("requireSignIn is required")
			}
			if err := st.claimApp(name); err != nil {
				return nil, err
			}
			a.setSignIn(*body.RequireSignIn)
			if err := a.checkSignInPorts(); err != nil {
				return nil, err
			}
			st.Apps[name] = a
			if err := s.apply(ctx, st); err != nil {
				return nil, err
			}
		} else if body.Action == "link-database" {
			if body.Database == nil {
				return nil, errors.New("database is required")
			}
			if err := s.setDatabase(ctx, st, name, *body.Database); err != nil {
				return nil, err
			}
		} else if err := s.action(ctx, st, name, body.Action); err != nil {
			return nil, err
		}
		if body.Action == "remove" {
			return nil, nil
		}
		a = st.Apps[name]
		c, _ := s.docker.inspect(ctx, name, a.ID)
		return view(st, name, a, c), nil
	}
	switch r.Pattern {
	case "GET " + appPath + "/{name}/logs":
		lines := 200
		if raw := r.URL.Query().Get("lines"); raw != "" {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > 2000 {
				return nil, errors.New("lines must be between 1 and 2000")
			}
			lines = n
		}
		return s.appLogs(ctx, st, name, lines)
	case "GET " + appPath + "/{name}/domains":
		return s.checkDomains(ctx, st, name)
	}
	return s.appDetail(ctx, st, name)
}

func (s service) addAppStorage(ctx context.Context, st *state, name, path string) (appView, error) {
	if err := s.addStorage(ctx, st, name, path); err != nil {
		return appView{}, err
	}
	a := st.Apps[name]
	c, _ := s.docker.inspect(ctx, name, a.ID)
	return view(st, name, a, c), nil
}

// appList, appDetail and appLogs are what both the HTTP API and the MCP server answer with, so
// the two surfaces cannot drift.
func (s service) appList(ctx context.Context, st *state) (appListView, error) {
	version, err := s.docker.call(ctx, "version", "--format", "{{.Server.Version}}")
	engine := engineView{Enabled: true, Available: err == nil}
	if err == nil {
		v := strings.TrimSpace(string(version))
		engine.Version = &v
	} else {
		m := err.Error()
		engine.Message = &m
	}
	apps := make([]appView, 0, len(st.Apps))
	for _, name := range sortedNames(st.Apps) {
		a := st.Apps[name]
		c, _ := s.docker.inspect(ctx, name, a.ID)
		apps = append(apps, view(st, name, a, c))
	}
	return appListView{Engine: engine, Apps: apps}, nil
}

func (s service) appDetail(ctx context.Context, st *state, name string) (appDetailView, error) {
	a, ok := st.Apps[name]
	if !ok {
		return appDetailView{}, errMissing
	}
	c, err := s.docker.inspect(ctx, name, a.ID)
	if errors.Is(err, errNoContainer) {
		// The panel needs a view to offer Redeploy and Remove.
		c.State.Error = "The container was deleted from Docker. Redeploy the app to recreate it."
	} else if err != nil {
		return appDetailView{}, err
	}
	checks := []healthCheckView{}
	if c.State.Health != nil {
		for i := len(c.State.Health.Log) - 1; i >= 0; i-- {
			check := c.State.Health.Log[i]
			checks = append(checks, healthCheckView{ExitCode: check.ExitCode, Output: st.redact(check.Output), At: check.End})
		}
	}
	var message, exitCode any
	if c.State.Error != "" {
		message = c.State.Error
	}
	if c.State.Status == "exited" || c.State.Status == "dead" || c.State.Status == "restarting" {
		exitCode = c.State.ExitCode
	}
	history := slices.Clone(a.History)
	slices.Reverse(history)
	if history == nil {
		history = []event{}
	}
	return appDetailView{History: history, App: view(st, name, a, c), HealthChecks: checks, Usage: s.docker.usage(ctx, c), ExitCode: exitCode, Error: message}, nil
}

func (s service) appLogs(ctx context.Context, st *state, name string, lines int) (logView, error) {
	a, ok := st.Apps[name]
	if !ok {
		return logView{}, errMissing
	}
	return st.redactLogs(s.docker.logs(ctx, a.ID, lines))
}
