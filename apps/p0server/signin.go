package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/github"
)

const (
	appCookie    = "__Host-p0s-app"
	flowCookie   = "__Host-p0s-flow"
	oauthCookie  = "__Host-p0s-oauth"
	providerPath = "/api/auth/provider"
	callbackPath = "/auth/callback"
)

var (
	errSignInConfig = errors.New("protected apps require TLS, an admin hostname, and a configured sign-in provider")
	emailPattern    = regexp.MustCompile("^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+$")
)

type signInProvider struct {
	Type         string   `json:"type"`
	Issuer       string   `json:"issuer"`
	ClientID     string   `json:"clientId"`
	ClientSecret string   `json:"clientSecret,omitempty"`
	Emails       []string `json:"emails"`
	Domains      []string `json:"domains"`
	Usernames    []string `json:"usernames"`
}

func secureURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.Fragment == ""
}

func (p signInProvider) complete() bool {
	return p.ClientID != "" && p.ClientSecret != "" &&
		(p.Type == "github" || p.Type == "oidc" && secureURL(p.Issuer))
}

func (st state) signInReady() bool {
	return st.Config.TLS && st.Config.Admin != "" && st.Config.BaseDomain != "" && st.Provider.complete()
}

func (st state) validateSignIn() error {
	for _, a := range st.Apps {
		if a.SignInKey != "" && !st.signInReady() {
			return errSignInConfig
		}
	}
	return nil
}

func (a *app) setSignIn(enabled bool) {
	if !enabled {
		a.SignInKey = ""
	} else if a.SignInKey == "" {
		a.SignInKey = secret()
	}
}

func (s service) providerSettings(w http.ResponseWriter, r *http.Request) {
	if !s.mayWait(w, r) {
		return
	}
	err := s.store.access(func(st *state) error {
		valid, browser := authorized(r, st)
		if !valid || !browser {
			apiError(w, 401, "failed", errors.New("portal sign-in required"))
			return nil
		}
		admin := st.Config.url(st.Config.Admin)
		if r.Method == http.MethodPost {
			if !exactOrigin(r, st.Config) {
				apiError(w, 403, "failed", errors.New("invalid origin"))
				return nil
			}
			var input struct {
				signInProvider
				// Left out, the current admin list is kept.
				Admins *adminList `json:"admins"`
			}
			if err := decode(w, r, &input); err != nil {
				return err
			}
			p := input.signInProvider
			admins := st.Admins
			if input.Admins != nil {
				admins = *input.Admins
			}
			if err := admins.normalize(); err != nil {
				return err
			}
			if p.Type == "" {
				p = signInProvider{}
			} else {
				if p.Type == "github" {
					p.Issuer = ""
				} else {
					p.Usernames = nil
				}
				if p.ClientSecret == "" && p.Type == st.Provider.Type && p.Issuer == st.Provider.Issuer && p.ClientID == st.Provider.ClientID {
					p.ClientSecret = st.Provider.ClientSecret
				}
				if !p.complete() {
					return errors.New("enter a supported provider, client ID, client secret and HTTPS issuer for OIDC")
				}
				for _, list := range [][]string{p.Emails, p.Domains, p.Usernames} {
					for i := range list {
						list[i] = strings.ToLower(strings.TrimSpace(list[i]))
					}
				}
				for _, email := range p.Emails {
					if !emailPattern.MatchString(email) {
						return errors.New("invalid email address in allow list")
					}
				}
				for _, domain := range p.Domains {
					if !validDomain(domain) {
						return errors.New("invalid email domain in allow list")
					}
				}
				for _, username := range p.Usernames {
					if !labelPattern.MatchString(username) {
						return errors.New("invalid GitHub username in allow list")
					}
				}
			}
			st.revokeAdmins(p, admins)
			st.Provider, st.Admins, st.AuthEpoch = p, admins, secret()
			if err := st.validateSignIn(); err != nil {
				return err
			}
			if err := s.store.save(st); err != nil {
				return errors.New("could not save sign-in settings")
			}
		}
		public := st.Provider
		public.ClientSecret = ""
		respond(w, 200, struct {
			signInProvider
			Admins      adminList `json:"admins"`
			RedirectURI string    `json:"redirectUri"`
		}{public, st.Admins, admin + callbackPath})
		return nil
	})
	if err != nil {
		apiError(w, 400, "failed", err)
	}
}

type identity struct {
	Email    string
	Username string
}

func (p signInProvider) allowedEmail(email string) bool {
	if !emailPattern.MatchString(email) {
		return false
	}
	_, domain, _ := strings.Cut(strings.ToLower(email), "@")
	return listed(p.Emails, email) || listed(p.Domains, domain)
}

func listed(list []string, value string) bool {
	for _, entry := range list {
		if strings.EqualFold(entry, value) {
			return true
		}
	}
	return false
}

type destination struct {
	name, url, key, epoch string
}

func (st state) destination(name, address string) (destination, bool) {
	a, ok := st.Apps[name]
	if !ok || a.SignInKey == "" || !st.signInReady() {
		return destination{}, false
	}
	if address != st.Config.url(a.Subdomain) {
		found := false
		for _, domain := range a.Domains {
			if address == "https://"+domain {
				found = true
				break
			}
		}
		if !found {
			return destination{}, false
		}
	}
	return destination{name, address, a.SignInKey, st.AuthEpoch}, true
}

type loginRecord struct {
	admin                                     bool
	epoch                                     string
	dest                                      destination
	browser, callbackBrowser, verifier, nonce string
	identity                                  identity
	expires                                   time.Time
}

// Keys are hashed, including session tokens and hand-off tickets. Store only
// short-lived process-local records so daemon restarts revoke every session.
type loginRecords struct {
	mu      sync.Mutex
	entries map[string]loginRecord
}

func (m *loginRecords) put(record loginRecord, lifetime time.Duration) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	if len(m.entries) >= 4096 {
		for key, entry := range m.entries {
			if !now.Before(entry.expires) {
				delete(m.entries, key)
			}
		}
		if len(m.entries) >= 4096 {
			return ""
		}
	}
	if m.entries == nil {
		m.entries = make(map[string]loginRecord)
	}
	token := secret()
	record.expires = now.Add(lifetime)
	m.entries[digest(token)] = record
	return token
}

func (m *loginRecords) get(token string, accept func(loginRecord) bool, consume bool) (loginRecord, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := digest(token)
	record, ok := m.entries[key]
	if !ok || !time.Now().Before(record.expires) || !accept(record) {
		return loginRecord{}, false
	}
	if consume {
		delete(m.entries, key)
	}
	return record, true
}

type signIn struct {
	store                                store
	client                               *http.Client
	starts, callbacks, tickets, sessions loginRecords
	// Separate so anonymous admin attempts cannot crowd out app sign-ins.
	admins loginRecords
}

func (s service) registerSignIn(mux *http.ServeMux) {
	auth := &signIn{store: s.store, client: &http.Client{
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	mux.HandleFunc("GET "+providerPath, s.providerSettings)
	mux.HandleFunc("POST "+providerPath, s.providerSettings)
	mux.HandleFunc("GET /auth/start", auth.portal)
	mux.HandleFunc("GET /auth/admin", auth.adminStart)
	mux.HandleFunc("GET "+callbackPath, auth.portal)
	mux.HandleFunc("/__p0s/", auth.app)
}

func browserCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: maxAge})
}

func cookieValue(r *http.Request, name string) string {
	cookie, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return cookie.Value
}

func (s *signIn) app(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	st, err := s.store.read()
	host := strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(r.Host), ":443"), ".")
	dest, ok := st.destination(r.Header.Get("X-P0s-App"), "https://"+host)
	if err != nil || !ok {
		http.Error(w, "Sign-in unavailable", http.StatusServiceUnavailable)
		return
	}
	// Keep the browser cookie and OAuth callback on the same canonical host.
	if strings.HasSuffix(strings.TrimSuffix(r.Host, ":443"), ".") && r.URL.Path == "/__p0s/login" {
		http.Redirect(w, r, dest.url+"/__p0s/login", http.StatusFound)
		return
	}
	session := cookieValue(r, appCookie)
	forApp := func(record loginRecord) bool { return record.dest == dest }
	switch {
	case r.URL.Path == "/__p0s/check" && r.Method == http.MethodGet:
		if record, ok := s.sessions.get(session, forApp, false); ok {
			if record.identity.Email != "" {
				w.Header().Set("X-P0s-Email", record.identity.Email)
			}
			if record.identity.Username != "" {
				w.Header().Set("X-P0s-Username", record.identity.Username)
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if method := r.Header.Get("X-Forwarded-Method"); method != "GET" && method != "HEAD" {
			http.Error(w, "Sign-in required", http.StatusUnauthorized)
			return
		}
		http.Redirect(w, r, "/__p0s/login", http.StatusFound)
	case r.URL.Path == "/__p0s/login" && r.Method == http.MethodGet:
		browser := secret()
		key := s.starts.put(loginRecord{dest: dest, browser: digest(browser)}, 5*time.Minute)
		if key == "" {
			http.Error(w, "Sign-in busy", http.StatusServiceUnavailable)
			return
		}
		browserCookie(w, flowCookie, browser, 600)
		http.Redirect(w, r, st.Config.url(st.Config.Admin)+"/auth/start?flow="+key, http.StatusFound)
	case r.URL.Path == "/__p0s/finish" && r.Method == http.MethodGet:
		browser := digest(cookieValue(r, flowCookie))
		record, ok := s.tickets.get(r.URL.Query().Get("ticket"), func(record loginRecord) bool {
			return forApp(record) && matches(record.browser, browser)
		}, true)
		if !ok {
			http.Error(w, "Sign-in expired or is invalid. Return to the app or panel and start sign-in again in the same browser.", http.StatusForbidden)
			return
		}
		const lifetime = 8 * time.Hour
		token := s.sessions.put(loginRecord{dest: dest, identity: record.identity}, lifetime)
		if token == "" {
			http.Error(w, "Sign-in busy", http.StatusServiceUnavailable)
			return
		}
		s.sessions.get(session, forApp, true)
		browserCookie(w, flowCookie, "", -1)
		browserCookie(w, appCookie, token, int(lifetime.Seconds()))
		http.Redirect(w, r, "/", http.StatusSeeOther)
	case r.URL.Path == "/__p0s/logout" && r.Method == http.MethodGet:
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, `<!doctype html><title>Sign out</title><form method="post"><button>Sign out of this app</button></form>`)
	case r.URL.Path == "/__p0s/logout" && r.Method == http.MethodPost:
		if len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != dest.url {
			http.Error(w, "Invalid origin", http.StatusForbidden)
			return
		}
		s.sessions.get(session, forApp, true)
		browserCookie(w, appCookie, "", -1)
		w.Write([]byte("Signed out."))
	default:
		http.NotFound(w, r)
	}
}

func (s *signIn) portal(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	st, err := s.store.read()
	admin := st.Config.url(st.Config.Admin)
	if err != nil || !st.signInReady() || "https://"+r.Host != admin {
		http.Error(w, "Sign-in unavailable", http.StatusServiceUnavailable)
		return
	}
	current := func(record loginRecord) bool {
		dest, ok := st.destination(record.dest.name, record.dest.url)
		return ok && dest == record.dest
	}
	ctx, cancel := context.WithTimeout(oidc.ClientContext(r.Context(), s.client), 20*time.Second)
	defer cancel()
	if r.URL.Path == "/auth/start" {
		record, ok := s.starts.get(r.URL.Query().Get("flow"), current, true)
		if !ok {
			http.Error(w, "Sign-in expired or is invalid. Return to the app or panel and start sign-in again in the same browser.", http.StatusForbidden)
			return
		}
		config, _, err := oauthConfig(ctx, st.Provider, admin)
		if err != nil {
			http.Error(w, "The sign-in provider could not be reached. Return to the app and try again in a few minutes.", http.StatusBadGateway)
			return
		}
		record.verifier, record.nonce = oauth2.GenerateVerifier(), secret()
		browser := secret()
		// The app and portal each bind their own leg of the flow.
		record.callbackBrowser = digest(browser)
		state := s.callbacks.put(record, 5*time.Minute)
		if state == "" {
			http.Error(w, "Sign-in busy", http.StatusServiceUnavailable)
			return
		}
		browserCookie(w, oauthCookie, browser, 300)
		options := []oauth2.AuthCodeOption{oauth2.S256ChallengeOption(record.verifier)}
		if st.Provider.Type == "oidc" {
			options = append(options, oidc.Nonce(record.nonce))
		}
		http.Redirect(w, r, config.AuthCodeURL(state, options...), http.StatusFound)
		return
	}

	browser := cookieValue(r, oauthCookie)
	if s.adminFinish(ctx, w, r, st, browser) {
		return
	}
	state := r.URL.Query().Get("state")
	code := r.URL.Query().Get("code")
	if browser == "" || state == "" || code == "" {
		http.Error(w, "Sign-in expired or is invalid. Return to the app or panel and start sign-in again in the same browser.", http.StatusForbidden)
		return
	}
	record, ok := s.callbacks.get(state, func(record loginRecord) bool {
		return current(record) && matches(record.callbackBrowser, digest(browser))
	}, true)
	if !ok {
		http.Error(w, "Sign-in expired or is invalid. Return to the app or panel and start sign-in again in the same browser.", http.StatusForbidden)
		return
	}
	browserCookie(w, oauthCookie, "", -1)
	record.identity, err = authenticate(ctx, st.Provider, admin, code, record)
	if err != nil {
		http.Error(w, "Sign-in failed or this account is not allowed. Try again with an allowed account, or ask the server owner to check access settings.", http.StatusForbidden)
		return
	}
	ticket := s.tickets.put(record, time.Minute)
	if ticket == "" {
		http.Error(w, "Sign-in busy", http.StatusServiceUnavailable)
		return
	}
	http.Redirect(w, r, record.dest.url+"/__p0s/finish?ticket="+ticket, http.StatusSeeOther)
}

func oauthConfig(ctx context.Context, p signInProvider, admin string) (oauth2.Config, *oidc.IDTokenVerifier, error) {
	config := oauth2.Config{ClientID: p.ClientID, ClientSecret: p.ClientSecret, RedirectURL: admin + callbackPath}
	if p.Type == "github" {
		config.Endpoint, config.Scopes = github.Endpoint, []string{"user:email"}
		return config, nil, nil
	}
	provider, err := oidc.NewProvider(ctx, p.Issuer)
	if err != nil {
		return config, nil, err
	}
	config.Endpoint, config.Scopes = provider.Endpoint(), []string{oidc.ScopeOpenID, "email"}
	var metadata struct {
		JWKS string `json:"jwks_uri"`
	}
	if err := provider.Claims(&metadata); err != nil || !secureURL(metadata.JWKS) ||
		!secureURL(config.Endpoint.AuthURL) || !secureURL(config.Endpoint.TokenURL) {
		return config, nil, errors.New("OIDC discovery requires HTTPS endpoints")
	}
	return config, provider.Verifier(&oidc.Config{ClientID: p.ClientID}), nil
}

func authenticate(ctx context.Context, p signInProvider, admin, code string, flow loginRecord) (identity, error) {
	config, verifier, err := oauthConfig(ctx, p, admin)
	if err != nil {
		return identity{}, err
	}
	token, err := config.Exchange(ctx, code, oauth2.VerifierOption(flow.verifier))
	if err != nil {
		return identity{}, err
	}
	denied := errors.New("account is not allowed")
	if verifier != nil {
		raw, _ := token.Extra("id_token").(string)
		id, err := verifier.Verify(ctx, raw)
		if err != nil || id.Nonce != flow.nonce {
			return identity{}, denied
		}
		var claims struct {
			Email           string `json:"email"`
			Verified        bool   `json:"email_verified"`
			AuthorizedParty string `json:"azp"`
		}
		if err := id.Claims(&claims); err != nil || !claims.Verified || !p.allowedEmail(claims.Email) ||
			((len(id.Audience) > 1 || claims.AuthorizedParty != "") && claims.AuthorizedParty != p.ClientID) {
			return identity{}, denied
		}
		return identity{Email: claims.Email}, nil
	}
	client := config.Client(ctx, token)
	var user struct{ Login string }
	if err := githubJSON(ctx, client, "/user", &user); err != nil {
		return identity{}, err
	}
	if !labelPattern.MatchString(strings.ToLower(user.Login)) {
		return identity{}, denied
	}
	result := identity{Username: user.Login}
	if listed(p.Usernames, user.Login) {
		return result, nil
	}
	for page := 1; page <= 10; page++ {
		var emails []struct {
			Email    string
			Verified bool
		}
		path := "/user/emails?" + url.Values{"per_page": {"100"}, "page": {strconv.Itoa(page)}}.Encode()
		if err := githubJSON(ctx, client, path, &emails); err != nil {
			return identity{}, err
		}
		for _, email := range emails {
			if email.Verified && p.allowedEmail(email.Email) {
				result.Email = email.Email
				return result, nil
			}
		}
		if len(emails) < 100 {
			break
		}
	}
	return identity{}, denied
}

func githubJSON(ctx context.Context, client *http.Client, path string, target any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com"+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	response, err := client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return errors.New("GitHub API request failed")
	}
	return json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(target)
}
