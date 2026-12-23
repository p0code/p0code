package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAdminSignIn(t *testing.T) {
	st := authState()
	st.Provider.Type = "github"
	st.Provider.Usernames = []string{"visitor"}
	st.Admins = adminList{Usernames: []string{"owner"}}
	st.Apps = map[string]app{}
	login := "owner"
	s := &signIn{store: store{dir: t.TempDir()}, client: &http.Client{Transport: testTransport(func(r *http.Request) (*http.Response, error) {
		body := `{"access_token":"access","token_type":"bearer"}`
		switch r.URL.Path {
		case "/user":
			body = `{"login":"` + login + `"}`
		case "/user/emails":
			body = `[]`
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	admin := st.Config.url(st.Config.Admin)
	signIn := func(withCookie bool) *httptest.ResponseRecorder {
		t.Helper()
		start := httptest.NewRecorder()
		s.adminStart(start, httptest.NewRequest("GET", admin+"/auth/admin", nil))
		if start.Code != 302 {
			t.Fatalf("start: %d %s", start.Code, start.Body)
		}
		to, _ := url.Parse(start.Header().Get("Location"))
		callback := httptest.NewRequest("GET", admin+callbackPath+"?code=code&state="+to.Query().Get("state"), nil)
		if withCookie {
			callback.AddCookie(start.Result().Cookies()[0])
		}
		w := httptest.NewRecorder()
		s.portal(w, callback)
		return w
	}
	session := func(w *httptest.ResponseRecorder) string {
		for _, c := range w.Result().Cookies() {
			if c.Name == cookieName {
				return c.Value
			}
		}
		return ""
	}
	if got := signIn(false); got.Code != 403 || session(got) != "" {
		t.Fatalf("callback without the browser cookie: %d", got.Code)
	}
	// Allowed to use protected apps is not the same as being an administrator.
	login = "visitor"
	if got := signIn(true); session(got) != "" || got.Header().Get("Location") != "/?signin=denied" {
		t.Fatal("app visitor became an administrator")
	}
	login = "owner"
	token := session(signIn(true))
	if token == "" {
		t.Fatal("administrator was refused")
	}
	saved, _ := s.store.read()
	r := httptest.NewRequest("GET", admin+"/", nil)
	r.AddCookie(&http.Cookie{Name: cookieName, Value: token})
	if valid, browser := authorized(r, &saved); !valid || !browser {
		t.Fatal("session not accepted")
	}
	saved.revokeAdmins(saved.Provider, saved.Admins)
	if valid, _ := authorized(r, &saved); !valid {
		t.Fatal("unchanged settings ended the session")
	}
	saved.revokeAdmins(saved.Provider, adminList{})
	if valid, _ := authorized(r, &saved); valid {
		t.Fatal("removed administrator kept a session")
	}
}

func TestRemovedAdministratorLosesTheirTokens(t *testing.T) {
	st := authState()
	st.Tokens = nil
	st.Admins = adminList{Usernames: []string{"owner", "other"}}
	issue(&st, "paired", false)
	issueFor(&st, credential{Username: "owner"}, "owner's client")
	issueFor(&st, credential{Username: "other"}, "other's client")
	labels := func() string {
		var out []string
		for _, c := range st.Tokens {
			out = append(out, c.Label)
		}
		return strings.Join(out, ",")
	}
	next := st.Provider
	next.ClientID = "rotated"
	st.revokeAdmins(next, st.Admins)
	if got := labels(); got != "paired,owner's client,other's client" {
		t.Fatalf("a rotated provider ended tokens: %s", got)
	}
	st.revokeAdmins(next, adminList{Usernames: []string{"owner"}})
	if got := labels(); got != "paired,owner's client" {
		t.Fatalf("after removing an administrator: %s", got)
	}
}

func TestPortalRefusesAgentsAndForeignOrigins(t *testing.T) {
	st := authState()
	st.Apps = map[string]app{}
	_, session := issue(&st, "browser", true)
	_, bearer := issue(&st, "agent", false)
	id := strings.Repeat("b", 64)
	var ran []string
	s := service{store: store{dir: t.TempDir()}, metrics: &metrics{proc: t.TempDir()}, docker: docker{run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		ran = append(ran, args[0])
		return []byte(`[{"Id":"` + id + `","Config":{"Labels":{"dev.p0code.deploy.app":"one"}}}]`), nil
	}}}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	admin := st.Config.url(st.Config.Admin)
	call := func(method, path, body, origin, cookie, token string) int {
		r := httptest.NewRequest(method, admin+path, strings.NewReader(body))
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if cookie != "" {
			r.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
		}
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for _, path := range []string{"/api/portal/session", "/api/portal/system", "/api/portal/containers", "/api/portal/apps/one", "/api/portal/sites"} {
		if got := call("GET", path, "", "", "", ""); got != 401 {
			t.Errorf("anonymous %s: %d", path, got)
		}
		if got := call("GET", path, "", "", "", bearer); got != 401 {
			t.Errorf("agent %s: %d", path, got)
		}
	}
	if got := call("GET", "/api/portal/system", "", "", session, ""); got != 200 {
		t.Fatalf("system: %d", got)
	}
	stop := "/api/portal/containers/" + id + "/actions"
	if got := call("POST", stop, `{"action":"stop"}`, st.Config.url("one"), session, ""); got != 403 {
		t.Errorf("foreign origin: %d", got)
	}
	if got := call("POST", stop, `{"action":"stop"}`, admin, session, ""); got != 400 {
		t.Errorf("app container controlled directly: %d", got)
	}
	if got := call("POST", "/api/portal/containers/--help/actions", `{"action":"stop"}`, admin, session, ""); got != 404 {
		t.Errorf("flag as ID: %d", got)
	}
	for _, command := range ran {
		if command == "stop" {
			t.Fatal("stopped a refused container")
		}
	}
	if got := call("POST", "/api/portal/logout", "", admin, session, ""); got != 200 {
		t.Fatalf("logout: %d", got)
	}
	if got := call("GET", "/api/portal/session", "", "", session, ""); got != 401 {
		t.Errorf("session survived logout: %d", got)
	}
}

func TestSites(t *testing.T) {
	sites, err := parseSites([]byte(`{"apps":{"http":{"servers":{
		"a":{"listen":[":80"],"routes":[{"match":[{"host":["web.example.test"]}],"handle":[{"handler":"static_response","headers":{"Location":["https://web.example.test"]}}]}]},
		"b":{"listen":[":443"],"routes":[{"match":[{"host":["web.example.test"]}],"handle":[{"handler":"subroute","routes":[{"handle":[{"handler":"vars","root":"/srv/web"},{"handler":"file_server"}]}]}]}]}}}}}`))
	if err != nil || len(sites) != 1 || !sites[0].HTTPS || strings.Join(sites[0].Serves, ",") != "Files from /srv/web" {
		t.Fatalf("%+v %v", sites, err)
	}
}

func TestMetrics(t *testing.T) {
	dir := t.TempDir()
	write := func(name, data string) {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	m := &metrics{proc: dir}
	write("meminfo", "MemTotal: 1000 kB\nMemAvailable: 400 kB\n")
	write("stat", "cpu 100 0 0 900 0 0 0 0 0 0\n")
	write("net/dev", "header\n lo: 5 0 0 0 0 0 0 0 5\n eth0: 1000 0 0 0 0 0 0 0 2000\n")
	start := time.Now().Add(-10 * time.Second)
	m.collect(start)
	write("stat", "cpu 150 0 0 950 0 0 0 0 0 0\n")
	write("net/dev", "header\n lo: 999 0 0 0 0 0 0 0 999\n eth0: 2000 0 0 0 0 0 0 0 4000\n")
	m.collect(start.Add(10 * time.Second))
	got := m.view(time.Hour).Samples
	if len(got) != 1 || got[0].CPU != 50 || got[0].Memory != 600*1024 || got[0].Rx != 100 || got[0].Tx != 200 {
		t.Fatalf("%+v", got)
	}
	if n := len(downsample(make([]sample, sampleKeep))); n > samplePoints {
		t.Fatalf("%d points", n)
	}
}
