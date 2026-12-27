package auth_test

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"p0d/internal/auth"
	"p0d/internal/authtest"
)

func newAuth(t *testing.T, home *authtest.Home) *auth.Authenticator {
	t.Helper()
	t.Setenv("P0CODE_SECRET_BACKEND", "file")
	a, err := auth.New(home.Dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	a.CookieName = "t3_session_1_abc"
	return a
}

func TestBearerSession(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "client", []string{"orchestration:read"}, "")
	a := newAuth(t, home)

	r := httptest.NewRequest("GET", "http://localhost/api/x", nil)
	r.Header.Set("Authorization", "Bearer "+home.SessionToken("s1", "client", time.Hour, ""))
	s, err := a.AuthenticateRequest(r)
	if err != nil {
		t.Fatal(err)
	}
	if s.SessionID != "s1" || len(s.Scopes) != 1 || s.Scopes[0] != "orchestration:read" {
		t.Fatalf("unexpected session %+v", s)
	}

	cases := map[string]string{
		"expired":   home.SessionToken("s1", "client", -time.Second, ""),
		"unknown":   home.SessionToken("nope", "client", time.Hour, ""),
		"tampered":  home.SessionToken("s1", "client", time.Hour, "") + "x",
		"malformed": "not-a-token",
	}
	for name, token := range cases {
		r.Header.Set("Authorization", "Bearer "+token)
		if _, err := a.AuthenticateRequest(r); err == nil || err.Reason != "invalid_credential" {
			t.Errorf("%s: want invalid_credential, got %v", name, err)
		}
	}

	r.Header.Del("Authorization")
	if _, err := a.AuthenticateRequest(r); err == nil || err.Reason != "missing_credential" {
		t.Errorf("want missing_credential, got %v", err)
	}

	home.Revoke(t, "s1")
	r.Header.Set("Authorization", "Bearer "+home.SessionToken("s1", "client", time.Hour, ""))
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Error("revoked session was accepted")
	}
}

func TestHomePathWithURLCharacters(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	parent := filepath.Join(filepath.Dir(home.Dir), "a#b?c %20")
	if err := os.Mkdir(parent, 0o700); err != nil {
		t.Fatal(err)
	}
	// Linked rather than moved: the fixture holds its database open.
	dir := filepath.Join(parent, "userdata")
	if err := os.Symlink(home.Dir, dir); err != nil {
		t.Skip(err)
	}
	t.Setenv("P0CODE_SECRET_BACKEND", "file")
	a, err := auth.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	r := httptest.NewRequest("GET", "http://localhost/api/x", nil)
	r.Header.Set("Authorization", "Bearer "+home.SessionToken("s1", "client", time.Hour, ""))
	if _, err := a.AuthenticateRequest(r); err != nil {
		t.Fatal(err)
	}
}

func TestCookieOrigin(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	a := newAuth(t, home)
	token := home.SessionToken("s1", "client", time.Hour, "")

	r := httptest.NewRequest("GET", "http://127.0.0.1:4000/api/x", nil)
	r.Header.Set("Cookie", "t3_session_1_abc="+token)
	r.Header.Set("Origin", "http://127.0.0.1:4000")
	if _, err := a.AuthenticateRequest(r); err != nil {
		t.Fatalf("same origin: %v", err)
	}
	r.Header.Set("Origin", "p0code://app")
	if _, err := a.AuthenticateRequest(r); err != nil {
		t.Fatalf("desktop origin: %v", err)
	}
	r.Header.Set("Origin", "http://127.0.0.1:5000")
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Fatal("cookie from another port's origin was accepted")
	}

	r.Header.Del("Origin")
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	if _, err := a.AuthenticateRequest(r); err != nil {
		t.Fatalf("read without an Origin: %v", err)
	}
	r.Header.Set("Upgrade", "websocket")
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Fatal("cross-site upgrade without an Origin was accepted")
	}
	r.Header.Del("Upgrade")
	r.Method = "POST"
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Fatal("cross-site POST without an Origin was accepted")
	}
}

func TestMcpSessionsRejected(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "m1", "mcp-client", authtest.AllScopes, "")
	a := newAuth(t, home)
	r := httptest.NewRequest("GET", "http://localhost/ws", nil)
	r.Header.Set("Authorization", "Bearer "+home.SessionToken("m1", "mcp-client", time.Hour, ""))
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Fatal("MCP client session was accepted outside /mcp")
	}
}

func TestWebSocketTicketAudience(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	a := newAuth(t, home)

	r := httptest.NewRequest("GET", "http://localhost/ws?wsTicket="+home.Ticket("s1", "rpc", ""), nil)
	if _, err := a.AuthenticateWebSocket(r, "rpc"); err != nil {
		t.Fatalf("rpc ticket on rpc route: %v", err)
	}
	if _, err := a.AuthenticateWebSocket(r, "media"); err == nil {
		t.Fatal("rpc ticket accepted on media route")
	}
	r = httptest.NewRequest("GET", "http://localhost/ws?wsTicket="+home.Ticket("s1", "", ""), nil)
	if _, err := a.AuthenticateWebSocket(r, "media"); err != nil {
		t.Fatalf("audience-less ticket: %v", err)
	}
}

func TestDpopBoundTicketAndToken(t *testing.T) {
	home := authtest.New(t)
	key := authtest.NewDpopKey()
	home.AddSession(t, "d1", "device", authtest.AllScopes, key.Thumbprint)
	a := newAuth(t, home)

	ticket := home.Ticket("d1", "rpc", key.Thumbprint)
	url := "http://127.0.0.1:4000/ws"
	proof := key.Proof("GET", url, ticket)
	r := httptest.NewRequest("GET", url+"?orchestrationProtocol=2&wsTicket="+ticket+"&dpop="+proof, nil)
	if _, err := a.AuthenticateWebSocket(r, "rpc"); err != nil {
		t.Fatalf("valid proof: %v", err)
	}
	if _, err := a.AuthenticateWebSocket(r, "rpc"); err == nil || err.DpopFailureReason != "replay" {
		t.Fatalf("replayed proof: want replay, got %v", err)
	}

	wrongURL := key.Proof("GET", "http://127.0.0.1:4001/ws", ticket)
	r = httptest.NewRequest("GET", url+"?wsTicket="+ticket+"&dpop="+wrongURL, nil)
	if _, err := a.AuthenticateWebSocket(r, "rpc"); err == nil || err.DpopFailureReason != "request_mismatch" {
		t.Fatalf("wrong htu: want request_mismatch, got %v", err)
	}

	other := authtest.NewDpopKey()
	r = httptest.NewRequest("GET", url+"?wsTicket="+ticket+"&dpop="+other.Proof("GET", url, ticket), nil)
	if _, err := a.AuthenticateWebSocket(r, "rpc"); err == nil || err.DpopFailureReason != "key_mismatch" {
		t.Fatalf("other key: want key_mismatch, got %v", err)
	}

	token := home.SessionToken("d1", "device", time.Hour, key.Thumbprint)
	r = httptest.NewRequest("GET", "http://127.0.0.1:4000/api/x?y=1", nil)
	r.Header.Set("Authorization", "DPoP "+token)
	r.Header.Set("DPoP", key.Proof("GET", "http://127.0.0.1:4000/api/x", token))
	if _, err := a.AuthenticateRequest(r); err != nil {
		t.Fatalf("DPoP access token: %v", err)
	}
	r.Header.Set("Authorization", "Bearer "+token)
	if _, err := a.AuthenticateRequest(r); err == nil {
		t.Fatal("DPoP-bound token accepted as a bearer token")
	}
}

func TestSocketSession(t *testing.T) {
	limited := []string{"orchestration:read"}
	for name, tc := range map[string]struct {
		subject string
		scopes  []string
		want    bool
		revoke  string // afterwards; ends the socket, which has used it
	}{
		"renewed":                   {"device", authtest.AllScopes, true, "new"},
		"renewed, original revoked": {"device", authtest.AllScopes, true, "old"},
		"other subject":             {"other", authtest.AllScopes, false, ""},
		"renewed with less":         {"device", limited, false, ""},
		"expired, no renewal":       {"", nil, false, ""},
	} {
		t.Run(name, func(t *testing.T) {
			home := authtest.New(t)
			home.AddSession(t, "old", "device", authtest.AllScopes, "key")
			a := newAuth(t, home)
			live := a.WatchSession(&auth.Session{SessionID: "old"})
			if ok, _, err := live.Valid(0); !ok || err != nil {
				t.Fatalf("live session reported invalid: %v", err)
			}
			home.Expire(t, "old")
			if tc.subject != "" {
				home.AddSession(t, "new", tc.subject, tc.scopes, "key")
			}
			if ok, _, _ := live.Valid(0); ok != tc.want {
				t.Fatalf("valid after expiry: %v, want %v", ok, tc.want)
			}
			if !tc.want {
				return
			}
			home.AddSession(t, "newer", "device", authtest.AllScopes, "key")
			home.Revoke(t, tc.revoke)
			if ok, _, _ := live.Valid(time.Hour); !ok {
				t.Fatal("read the database again within maxAge")
			}
			if ok, _, _ := live.Valid(0); ok {
				t.Fatal("still valid after a session it used was revoked")
			}
		})
	}
}

func TestExpiredRowRejectsToken(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	home.Expire(t, "s1")
	if _, err := newAuth(t, home).VerifySessionToken(home.SessionToken("s1", "client", time.Hour, "")); err == nil {
		t.Fatal("token of an expired session accepted")
	}
}

func TestPruneReplayMarkers(t *testing.T) {
	home := authtest.New(t)
	secrets := filepath.Join(home.Dir, "secrets")
	aged := time.Now().Add(-25 * time.Hour)
	for name, modified := range map[string]time.Time{
		"dpop-proof-old.bin": aged, "dpop-proof-new.bin": time.Now().Add(-23 * time.Hour),
		"dpop-proof-old.tmp": aged, "server-signing-key.bin": aged,
	} {
		path := filepath.Join(secrets, name)
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	if err := newAuth(t, home).PruneReplayMarkers(); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(secrets)
	var left []string
	for _, entry := range entries {
		left = append(left, entry.Name())
	}
	if want := []string{"dpop-proof-new.bin", "dpop-proof-old.tmp", "server-signing-key.bin"}; !slices.Equal(left, want) {
		t.Fatalf("left %v, want %v", left, want)
	}
}

func TestCookieName(t *testing.T) {
	name, legacy := auth.CookieName(3773, "127.0.0.1", "/home/u/.p0code/userdata", "env")
	if legacy != "" || len(name) != len("t3_session_3773_")+12 {
		t.Fatalf("loopback name %q legacy %q", name, legacy)
	}
	name, legacy = auth.CookieName(3773, "0.0.0.0", "/x", "env")
	if legacy != "t3_session" || len(name) != len("t3_session_")+12 {
		t.Fatalf("remote name %q legacy %q", name, legacy)
	}
}

func TestHTTPSCookies(t *testing.T) {
	home := authtest.New(t)
	a := newAuth(t, home)
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	a.LegacyCookieName = "t3_session"
	token := home.SessionToken("s1", "client", time.Hour, "")
	for cookie, accepted := range map[string]bool{"__Host-t3_session_1_abc": true, "t3_session_1_abc": false, "t3_session": false} {
		r := httptest.NewRequest("GET", "http://p0.example/ws", nil)
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set("Cookie", cookie+"="+token)
		if _, err := a.AuthenticateRequest(r); (err == nil) != accepted {
			t.Errorf("%s over HTTPS: %v, want accepted=%v", cookie, err, accepted)
		}
	}
}

func TestReloadIfReplaced(t *testing.T) {
	home := authtest.New(t)
	a := newAuth(t, home)
	home.AddSession(t, "old", "client", authtest.AllScopes, "")
	oldToken := home.SessionToken("old", "client", time.Hour, "")
	if _, err := a.VerifySessionToken(oldToken); err != nil {
		t.Fatal(err)
	}
	a.ReloadIfReplaced()
	if _, err := a.VerifySessionToken(oldToken); err != nil {
		t.Fatalf("unchanged home: %v", err)
	}
	if _, err := a.IssueDesktopSession(auth.ClientMetadata{}); err != nil {
		t.Fatal(err)
	}

	next := authtest.New(t)
	next.AddSession(t, "new", "client", authtest.AllScopes, "")
	if err := os.Rename(home.Dir, home.Dir+".replaced"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(next.Dir, home.Dir); err != nil {
		t.Fatal(err)
	}
	a.ReloadIfReplaced()
	if _, err := a.VerifySessionToken(next.SessionToken("new", "client", time.Hour, "")); err != nil {
		t.Errorf("session of the current home: %v", err)
	}
	if _, err := a.VerifySessionToken(oldToken); err == nil {
		t.Error("session of the replaced home still accepted")
	}
	issued, err := a.IssueDesktopSession(auth.ClientMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.VerifySessionToken(issued.Token); err != nil {
		t.Errorf("session issued after the replacement: %v", err)
	}
}
