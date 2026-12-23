package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	jose "github.com/go-jose/go-jose/v4"
)

func authState() state {
	return state{
		Config:   config{BaseDomain: "apps.example.test", TLS: true, Admin: "admin"},
		Apps:     map[string]app{"one": {Subdomain: "one", SignInKey: "key"}, "two": {Subdomain: "two", SignInKey: "other"}},
		Provider: signInProvider{Type: "oidc", ClientID: "client", ClientSecret: "sentinel-secret", Domains: []string{"example.test"}},
	}
}

func fakeOIDC(t *testing.T, edit func(map[string]any)) *httptest.Server {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: key}, nil)
	if err != nil {
		t.Fatal(err)
	}
	challenge := sha256.Sum256([]byte("verifier"))
	var provider *httptest.Server
	provider = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			json.NewEncoder(w).Encode(map[string]any{"issuer": provider.URL, "authorization_endpoint": provider.URL + "/authorize",
				"token_endpoint": provider.URL + "/token", "jwks_uri": provider.URL + "/keys", "id_token_signing_alg_values_supported": []string{"RS256"}})
		case "/keys":
			json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey, Algorithm: "RS256", Use: "sig"}}})
		case "/token":
			if r.FormValue("code") != "code" || r.FormValue("code_verifier") != "verifier" ||
				r.FormValue("redirect_uri") != "https://admin.apps.example.test/auth/callback" {
				http.Error(w, "bad exchange", 400)
				return
			}
			claims := map[string]any{"iss": provider.URL, "aud": "client", "sub": "account",
				"exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix(), "nonce": "nonce", "email": "person@example.test", "email_verified": true}
			edit(claims)
			payload, _ := json.Marshal(claims)
			jws, _ := signer.Sign(payload)
			raw, _ := jws.CompactSerialize()
			if claims["broken_signature"] == true {
				raw = raw[:strings.LastIndex(raw, ".")+1] + base64.RawURLEncoding.EncodeToString(challenge[:])
			}
			json.NewEncoder(w).Encode(map[string]string{"id_token": raw, "access_token": "access", "token_type": "Bearer"})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	return provider
}

func TestOIDCIdentity(t *testing.T) {
	for _, tc := range []struct {
		claim string
		value any
	}{
		{}, {"email_verified", false}, {"email", "person@sub.example.test"}, {"nonce", "other"},
		{"iss", "https://other.test"}, {"aud", "other"}, {"exp", time.Now().Add(-time.Hour).Unix()},
		{"broken_signature", true}, {"azp", "other"},
	} {
		t.Run(tc.claim, func(t *testing.T) {
			provider := fakeOIDC(t, func(claims map[string]any) {
				if tc.claim != "" {
					claims[tc.claim] = tc.value
				}
			})
			p := authState().Provider
			p.Issuer = provider.URL
			ctx := oidc.ClientContext(context.Background(), provider.Client())
			id, err := authenticate(ctx, p, "https://admin.apps.example.test", "code", loginRecord{verifier: "verifier", nonce: "nonce"})
			if tc.claim == "" {
				if err != nil || id.Email != "person@example.test" {
					t.Fatalf("identity = %v, %v", id, err)
				}
				p.Domains = nil
				if _, err := authenticate(ctx, p, "https://admin.apps.example.test", "code", loginRecord{verifier: "verifier", nonce: "nonce"}); err == nil {
					t.Fatal("empty list allowed")
				}
			} else if err == nil {
				t.Fatalf("accepted invalid claim %s", tc.claim)
			}
		})
	}
}

type testTransport func(*http.Request) (*http.Response, error)

func (f testTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestGitHubIdentity(t *testing.T) {
	for _, tc := range []struct{ verified, username, want bool }{{true, false, true}, {false, false, false}, {false, true, true}} {
		client := &http.Client{Transport: testTransport(func(r *http.Request) (*http.Response, error) {
			body := ""
			switch r.URL.Host + r.URL.Path {
			case "github.com/login/oauth/access_token":
				if r.FormValue("code_verifier") != "verifier" || r.FormValue("code") != "code" {
					return nil, fmt.Errorf("missing PKCE verifier or code")
				}
				body = `{"access_token":"access","token_type":"bearer"}`
			case "api.github.com/user":
				body = `{"login":"Person","email":"unverified@example.test"}`
			case "api.github.com/user/emails":
				body = fmt.Sprintf(`[{"email":"person@example.test","verified":%t}]`, tc.verified)
			default:
				return nil, fmt.Errorf("unexpected request %s", r.URL)
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		p := authState().Provider
		p.Type = "github"
		if tc.username {
			p.Usernames = []string{"person"}
		}
		id, err := authenticate(oidc.ClientContext(context.Background(), client), p, "https://admin.apps.example.test", "code", loginRecord{verifier: "verifier"})
		if (err == nil) != tc.want || tc.want && (id.Username != "Person" || (id.Email != "") != tc.verified) {
			t.Fatalf("%+v: %v, %v", tc, id, err)
		}
	}
}

func TestSignInBrowserAndRevocation(t *testing.T) {
	st := authState()
	st.Provider.Type = "github"
	st.Provider.Usernames = []string{"person"}
	s := &signIn{store: store{dir: t.TempDir()}, client: &http.Client{Transport: testTransport(func(r *http.Request) (*http.Response, error) {
		body := `{"login":"person"}`
		if r.URL.Host == "github.com" {
			if r.FormValue("code_verifier") == "" {
				t.Error("missing verifier")
			}
			body = `{"access_token":"access","token_type":"bearer"}`
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	jar, _ := cookiejar.New(nil)
	appURL, adminURL := st.Config.url("one"), st.Config.url("admin")
	call := func(method, raw, app string, cookies bool, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, raw, nil)
		if cookies {
			for _, c := range jar.Cookies(r.URL) {
				r.AddCookie(c)
			}
		}
		w := httptest.NewRecorder()
		if app == "" {
			s.portal(w, r)
		} else {
			r.Header.Set("X-P0s-App", app)
			r.Header.Set("X-Forwarded-Method", "GET")
			r.Header.Set("Origin", appURL)
			s.app(w, r)
		}
		if w.Code != status {
			t.Fatalf("%s %s: got HTTP %d, want %d: %s", method, raw, w.Code, status, w.Body)
		}
		if cookies {
			jar.SetCookies(r.URL, w.Result().Cookies())
		}
		return w
	}
	call("GET", appURL+"/__p0s/check", "one", true, 302)
	call("GET", "https://ONE.apps.example.test:443/__p0s/check", "one", false, 302)
	call("GET", "https://two.apps.example.test./__p0s/check", "one", false, 503)
	if got := call("GET", "https://one.apps.example.test./__p0s/login", "one", false, 302).Header().Get("Location"); got != appURL+"/__p0s/login" {
		t.Fatal(got)
	}
	begin := call("GET", appURL+"/__p0s/login", "one", true, 302).Header().Get("Location")
	authURL, _ := url.Parse(call("GET", begin, "", true, 302).Header().Get("Location"))
	q := authURL.Query()
	if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("redirect_uri") != adminURL+callbackPath {
		t.Fatal(authURL)
	}
	callback := adminURL + callbackPath + "?code=code&state=" + q.Get("state")
	call("GET", callback, "", false, 403)
	call("GET", adminURL+callbackPath+"?code=code&state=wrong", "", true, 403)
	finish := call("GET", callback, "", true, 303).Header().Get("Location")
	call("GET", callback, "", true, 403)
	call("GET", finish, "one", false, 403)
	call("GET", strings.Replace(finish, appURL, st.Config.url("two"), 1), "two", true, 403)
	response := call("GET", finish, "one", true, 303)
	for _, c := range response.Result().Cookies() {
		if c.Domain != "" || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" {
			t.Fatal(c)
		}
	}
	call("GET", finish, "one", true, 403)
	u, _ := url.Parse(appURL)
	session := jar.Cookies(u)[0].Value
	if _, ok := s.sessions.entries[digest(session)]; !ok {
		t.Fatal("session was not stored hashed")
	}

	// The deployment lock can be held while a protected request is authorized.
	done := make(chan struct{})
	if err := s.store.access(func(*state) error {
		go func() {
			defer close(done)
			r := httptest.NewRequest("GET", appURL+"/__p0s/check", nil)
			r.Header.Set("X-P0s-App", "one")
			r.AddCookie(&http.Cookie{Name: appCookie, Value: session})
			w := httptest.NewRecorder()
			s.app(w, r)
			if w.Code != 204 || w.Header().Get("X-P0s-Username") != "person" {
				t.Errorf("auth check: %d %v", w.Code, w.Header())
			}
		}()
		select {
		case <-done:
		case <-time.After(time.Second):
			return fmt.Errorf("authorization blocked on deploy lock")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	call("GET", st.Config.url("two")+"/__p0s/check", "two", true, 302)
	call("GET", appURL+"/__p0s/check", "two", true, 503)
	st.AuthEpoch = "changed"
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	call("GET", appURL+"/__p0s/check", "one", true, 302)
	st.AuthEpoch = ""
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	call("POST", appURL+"/__p0s/logout", "one", true, 200)
	call("GET", appURL+"/__p0s/check", "one", true, 302)
	a := st.Apps["one"]
	key := a.SignInKey
	a.setSignIn(false)
	a.setSignIn(true)
	if key == a.SignInKey {
		t.Fatal("reused session generation")
	}
}

func TestProviderSettingsAndRoute(t *testing.T) {
	st := authState()
	st.Provider.Issuer = "https://id.example.test"
	st.Apps["one"] = app{Subdomain: "one", SignInKey: "key", ID: strings.Repeat("a", 64), Current: revision{Port: 80}}
	_, token := issue(&st, "test", true)
	s := service{store: store{dir: t.TempDir()}, listen: defaultListen, docker: docker{run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		return fmt.Appendf(nil, `[{"Id":%q,"State":{"Status":"running"},"Config":{"Labels":{"dev.p0code.deploy.app":"one"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"32000"}]}}}]`, args[len(args)-1]), nil
	}}}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	call := func(method, body, origin, cookie string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, st.Config.url(st.Config.Admin)+providerPath, strings.NewReader(body))
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		r.AddCookie(&http.Cookie{Name: cookie, Value: token})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("got HTTP %d want %d: %s", w.Code, status, w.Body)
		}
		if strings.Contains(w.Body.String(), st.Provider.ClientSecret) || strings.Contains(w.Body.String(), "clientSecret") {
			t.Fatal("secret exposed")
		}
		return w.Body.String()
	}
	admin := st.Config.url(st.Config.Admin)
	if !strings.Contains(call("GET", "", "", cookieName, 200), admin+callbackPath) {
		t.Fatal("missing redirect URI")
	}
	call("GET", "", "", appCookie, 401)
	call("POST", `{"type":""}`, st.Config.url("one"), cookieName, 403)
	call("POST", `{"type":""}`, admin, cookieName, 400)
	call("POST", `{"type":"oidc","issuer":"https://id.example.test","clientId":"client","emails":["new@example.test"]}`, admin, cookieName, 200)
	saved, err := s.store.read()
	if err != nil || saved.AuthEpoch == st.AuthEpoch || saved.Provider.ClientSecret != st.Provider.ClientSecret {
		t.Fatal("provider change was not persisted")
	}
	for _, c := range []config{{BaseDomain: st.Config.BaseDomain, Admin: "admin"}, {BaseDomain: st.Config.BaseDomain, TLS: true}} {
		bad := st
		bad.Config = c
		if bad.validateSignIn() == nil {
			t.Fatal("accepted incomplete configuration")
		}
	}
	snippet := string(s.snippet(context.Background(), &st, ""))
	for _, expected := range []string{"request_header -X-P0s-*", "request_header -X-P0s_*", "request_header -X_P0s-*", "request_header -X_P0s_*", "forward_auth " + defaultListen, "uri /__p0s/check",
		"copy_headers X-P0s-Email X-P0s-Username", "@sign_in path /__p0s/login /__p0s/finish /__p0s/logout", "header_up Cookie", "127.0.0.1:32000"} {
		if !strings.Contains(snippet, expected) {
			t.Errorf("missing %q in %s", expected, snippet)
		}
	}
	if caddy, err := exec.LookPath("caddy"); err == nil {
		cmd := exec.Command(caddy, "adapt", "--config", "-", "--adapter", "caddyfile")
		cmd.Stdin = strings.NewReader(snippet)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Caddy rejected snippet: %v: %s", err, output)
		}
	}
}
