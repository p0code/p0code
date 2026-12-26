package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPairAndOrigin(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	code := newCode()
	if err := s.store.access(func(st *state) error {
		st.Config = config{BaseDomain: "apps.example.com", TLS: true, Admin: "admin"}
		st.Codes = []credential{{Hash: digest(strings.ReplaceAll(code, "-", "")), Expires: time.Now().Add(time.Minute)}, {Hash: digest("EXPIRED"), Expires: time.Now().Add(-time.Minute)}}
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	call := func(method, path, body, origin, bearer string, cookie *http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "https://admin.apps.example.com"+path, strings.NewReader(body))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	good := "https://admin.apps.example.com"
	bad := "https://sibling.apps.example.com"
	body := fmt.Sprintf(`{"code":%q}`, strings.ToLower(code))
	want := func(rec *httptest.ResponseRecorder, status int) {
		t.Helper()
		if rec.Code != status {
			t.Fatalf("status %d, want %d: %s", rec.Code, status, rec.Body)
		}
	}
	want(call("GET", appPath+"/missing", "", "", "", nil), 401)
	want(call("POST", "/api/auth/pair", `{"code":"EXPIRED"}`, "", "", nil), 401)
	want(call("POST", "/api/auth/login", body, bad, "", nil), 403)
	login := call("POST", "/api/auth/login", body, good, "", nil)
	want(login, 200)
	cookies := login.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal("missing cookie")
	}
	c := cookies[0]
	if c.Name != cookieName || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" {
		t.Fatalf("unsafe cookie: %v", c)
	}
	want(call("POST", "/api/auth/pair", body, "", "", nil), 401)
	want(call("POST", appPath+"/missing/actions", `{"action":"stop"}`, bad, "", c), 403)
	want(call("POST", appPath+"/missing/actions", `{"action":"stop"}`, "", "", c), 403)
	want(call("POST", appPath+"/missing/actions", `{"action":"stop"}`, good, "", c), 404)
	want(call("GET", appPath+"/missing", "", "", c.Value, nil), 401)
	code = newCode()
	if err := s.store.access(func(st *state) error {
		st.Codes = append(st.Codes, credential{Hash: digest(strings.ReplaceAll(code, "-", "")), Expires: time.Now().Add(time.Minute)})
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	paired := call("POST", "/api/auth/pair", fmt.Sprintf(`{"code":%q}`, code), "", "", nil)
	want(paired, 200)
	var reply map[string]string
	if err := json.Unmarshal(paired.Body.Bytes(), &reply); err != nil || reply["token"] == "" {
		t.Fatal("missing bearer token")
	}
	want(call("POST", appPath+"/missing/actions", `{"action":"stop"}`, "", reply["token"], nil), 404)
	file := filepath.Join(s.store.dir, "state.json")
	info, err := os.Stat(file)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("state permissions: %v %v", info, err)
	}
	raw, err := os.ReadFile(file)
	if err != nil || strings.Contains(string(raw), code) || strings.Contains(string(raw), reply["token"]) || strings.Contains(string(raw), c.Value) {
		t.Fatal("credentials persisted in cleartext")
	}
	for i := 0; i < 20; i++ {
		paired = call("POST", "/api/auth/pair", body, "", "", nil)
	}
	want(paired, 429)
}

func TestSubdomains(t *testing.T) {
	st := state{Config: config{Admin: "admin"}, Apps: map[string]app{"one": {Subdomain: "taken"}}}
	for _, bad := range []string{"", "-one", "one-", "a.b.c", ".a", "a.", "a..b", "a b", "a\nb", "a{}", strings.Repeat("a", 64), "UPPER"} {
		if st.available(bad, "") == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if err := st.available("api.shop", ""); err != nil {
		t.Fatal(err)
	}
	for _, label := range []string{"admin", "taken"} {
		if !errors.Is(st.available(label, "other"), errConflict) {
			t.Errorf("missed conflict for %q", label)
		}
	}
	if !errors.Is(st.available("cname", "cname"), errReserved) {
		t.Fatal("reserved DNS target accepted")
	}
	st.Apps["old"] = app{Subdomain: "cname"}
	if err := st.available("cname", "old"); err != nil {
		t.Fatal(err)
	}
	if err := st.available("taken", "one"); err != nil {
		t.Fatal(err)
	}
	if validDomain("example.com\n{}") || !validDomain("apps.example.com") {
		t.Fatal("base-domain validation")
	}
}

func TestRoutesAndRollback(t *testing.T) {
	ready := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	defer ready.Close()
	readyPort := strings.TrimPrefix(ready.URL, "http://127.0.0.1:")
	if _, err := strconv.Atoi(readyPort); err != nil {
		t.Fatal(err)
	}
	const oldID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const newID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	const imageID = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	dir := t.TempDir()
	path := filepath.Join(dir, "p0server.caddy")
	before := "# old snippet\n"
	if err := os.WriteFile(path, []byte(before), 0600); err != nil {
		t.Fatal(err)
	}
	st := state{Config: config{BaseDomain: "apps.example.com"}, Apps: map[string]app{"one": {ID: oldID, Subdomain: "one", Current: revision{Port: 80}}}, Snippet: path}
	statuses := map[string]string{oldID: "running"}
	fail := "reload"
	failAt := 1
	reloads := 0
	crashNew := false
	legacyImage := false
	startError := ""
	candidateName := "two"
	fake := func(_ context.Context, bin string, args ...string) ([]byte, error) {
		if bin == "caddy" {
			if args[0] == "adapt" {
				return []byte(`{"apps":{"http":{"servers":{"test":{"routes":[{"match":[{"host":["one.apps.example.com"]}]}]}}}}}`), nil
			}
			if args[0] == "reload" {
				reloads++
			}
			if args[0] == fail && (fail != "reload" || reloads == failAt) {
				fail = ""
				if args[0] == "validate" {
					return []byte("ambiguous site definition"), errors.New("exit 1")
				}
				return nil, errors.New("reload failed")
			}
			return nil, nil
		}
		id := args[len(args)-1]
		switch args[0] {
		case "container":
			name := "one"
			port := "32001"
			if id == newID {
				name = candidateName
				port = readyPort
			}
			return fmt.Appendf(nil, `[{"Id":%q,"State":{"Status":%q},"Config":{"Labels":{"dev.p0code.deploy.app":%q}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":%q}]}}}]`, id, statuses[id], name, port), nil
		case "pull", "ps":
			return nil, nil
		case "image":
			if legacyImage {
				return fmt.Appendf(nil, `[{"Id":%q,"Config":{"ExposedPorts":{}}}]`, imageID), nil
			}
			return fmt.Appendf(nil, `[{"Id":%q,"Config":{"ExposedPorts":{"80/tcp":{}}}}]`, imageID), nil
		case "create":
			if crashNew {
				if statuses[oldID] != "running" {
					t.Error("old app stopped before candidate readiness")
				}
				data, _ := os.ReadFile(path)
				if !strings.Contains(string(data), "127.0.0.1:32001") {
					t.Error("old traffic removed before candidate readiness")
				}
			}
			if strings.Contains(strings.Join(args, " "), "private-value") {
				t.Error("env leaked into argv")
			}
			created := newID
			if statuses[created] != "" {
				created = oldID
			}
			statuses[created] = "created"
			return []byte(created), nil
		case "start":
			if startError != "" {
				return []byte(startError), errors.New("start failed")
			}
			statuses[id] = "running"
			if crashNew && id == newID {
				statuses[id] = "exited"
			}
		case "stop":
			statuses[id] = "exited"
		case "logs":
			return []byte("startup failed marker\n"), nil
		case "rm":
			delete(statuses, id)
		default:
			t.Fatalf("unexpected command %s %v", bin, args)
		}
		return nil, nil
	}
	s := service{store: store{dir: dir}, run: fake, docker: docker{run: fake}, listen: defaultListen}
	ctx := context.Background()
	route := string(s.snippet(ctx, &st, ""))
	if !strings.Contains(route, "  reverse_proxy 127.0.0.1:32001 {") {
		t.Fatal(route)
	}
	statuses[oldID] = "exited"
	st.Config.TLS, st.Config.Admin = true, "admin"
	route = string(s.snippet(ctx, &st, ""))
	if !strings.Contains(route, "admin.apps.example.com {\n reverse_proxy "+defaultListen) || !strings.Contains(route, "one.apps.example.com {\n respond \"App unavailable\" 503") ||
		!strings.Contains(route, "http://one.apps.example.com {\n redir https://one.apps.example.com{uri} 308") ||
		!strings.Contains(route, "http://admin.apps.example.com {\n redir https://admin.apps.example.com{uri} 308") {
		t.Fatal(route)
	}
	statuses[oldID] = "running"
	st.Config.TLS, st.Config.Admin = false, ""
	if err := s.apply(ctx, &st); err == nil || reloads != 2 {
		t.Fatalf("reload recovery: %v, reloads: %d", err, reloads)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != before {
		t.Fatalf("snippet restore: %s, %v", data, err)
	}
	if err := s.apply(ctx, &st); err != nil {
		t.Fatal(err)
	}
	fail = "validate"
	err = s.deploy(ctx, &st, deployInput{Name: "two", Source: source{Kind: "image", Image: "example/app"}, Env: map[string]string{"SECRET": "private-value"}})
	if !errors.Is(err, errConflict) || statuses[newID] != "" || len(st.Apps) != 1 {
		t.Fatalf("deploy rollback: %v, %v, %v", err, statuses, st.Apps)
	}
	data, err = os.ReadFile(path)
	if err != nil || !strings.Contains(string(data), "127.0.0.1:32001") || strings.Contains(string(data), "two.apps") {
		t.Fatalf("unexpected snippet: %s, %v", data, err)
	}
	fail = "reload"
	failAt = reloads + 2
	if err := s.action(ctx, &st, "one", "stop"); err == nil || statuses[oldID] != "running" {
		t.Fatalf("stop rollback: %v, %v", err, statuses)
	}
	if err := s.action(ctx, &st, "one", "stop"); err != nil {
		t.Fatal(err)
	}
	if route := string(s.snippet(ctx, &st, "")); !strings.Contains(route, "503") || strings.Contains(route, "reverse_proxy") {
		t.Fatal(route)
	}
	if err := s.action(ctx, &st, "one", "start"); err != nil {
		t.Fatal(err)
	}
	crashNew, candidateName = true, "one"
	err = s.deploy(ctx, &st, deployInput{Name: "one", Source: source{Kind: "image", Image: "example/app:next"}})
	var startup *startupError
	if !errors.As(err, &startup) || !strings.Contains(startup.output, "startup failed marker") {
		t.Fatalf("startup failure lost diagnostics: %v", err)
	}
	if statuses[oldID] != "running" || statuses[newID] != "" || st.Apps["one"].ID != oldID {
		t.Fatalf("crashed candidate replaced old app: %v %+v", statuses, st.Apps["one"])
	}
	data, err = os.ReadFile(path)
	if err != nil || !strings.Contains(string(data), "127.0.0.1:32001") {
		t.Fatalf("crashed candidate removed old traffic: %s %v", data, err)
	}

	crashNew, legacyImage = false, true
	legacy := st.Apps["one"]
	legacy.Current = revision{Image: "p0s-build/one:legacy", ImageID: imageID}
	st.Apps["one"] = legacy
	if err := s.setEnv(ctx, &st, "one", map[string]string{"MODE": "worker"}); err != nil {
		t.Fatalf("legacy portless env edit: %v", err)
	}
	if err := s.action(ctx, &st, "one", "rollback"); err != nil {
		t.Fatalf("legacy portless rollback: %v", err)
	}
	if err := s.action(ctx, &st, "one", "redeploy"); err != nil {
		t.Fatalf("legacy portless redeploy: %v", err)
	}
	if st.Apps["one"].Current.Port != 0 {
		t.Fatal("legacy portless revision gained an HTTP port")
	}

	for _, message := range []string{`exec: "/missing": executable file not found in $PATH`, `exec: "/app": permission denied`} {
		startError = message
		before := st.Apps["one"].ID
		err := s.setEnv(ctx, &st, "one", map[string]string{"MODE": "broken"})
		var startup *startupError
		if !errors.As(err, &startup) || !strings.Contains(startup.output, message) || !strings.Contains(startup.Error(), "CMD") {
			t.Fatalf("CMD failure misreported: %v", err)
		}
		if st.Apps["one"].ID != before || statuses[before] != "running" {
			t.Fatal("broken CMD replaced previous app")
		}
	}

	startError = "permission denied while trying to connect to the Docker daemon socket"
	_, err = s.docker.call(ctx, "start", st.Apps["one"].ID)
	var misclassified *startupError
	if err == nil || errors.As(err, &misclassified) {
		t.Fatalf("Docker permission failure blamed on CMD: %v", err)
	}
	canceled, stop := context.WithCancel(ctx)
	stop()
	_, err = s.docker.call(canceled, "start", st.Apps["one"].ID)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("startup cancellation lost: %v", err)
	}

}

func TestOutOfMemoryDiagnostics(t *testing.T) {
	id := strings.Repeat("a", 64)
	st := state{Apps: map[string]app{"web": {ID: id}}}
	s := service{docker: docker{run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[0] == "logs" {
			return nil, nil
		}
		return fmt.Appendf(nil, `[{"Id":%q,"Config":{"Labels":{"dev.p0code.deploy.app":"web"}},"State":{"Status":"restarting","ExitCode":137,"OOMKilled":true}}]`, id), nil
	}}}
	ctx := context.Background()
	detail, err := s.appDetail(ctx, &st, "web")
	if err != nil || !detail.App.OOMKilled || detail.ExitCode != 137 {
		t.Fatalf("missing Docker evidence: %+v, %v", detail, err)
	}
	if err := s.docker.waitReady(ctx, "web", id, 80); err == nil || !strings.Contains(err.Error(), "out-of-memory") {
		t.Fatalf("wrong startup diagnosis: %v", err)
	}
}

func TestPortalDeploymentPairing(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	st := authState()
	_, cookie := issue(&st, "admin", true)
	_, apiToken := issue(&st, "api", false)
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	origin := st.Config.url(st.Config.Admin)
	const create = "/api/portal/deploy-pair"
	const pair = "/api/auth/pair"
	call := func(path, from, session, bearer, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", origin+path, strings.NewReader(body))
		if from != "" {
			req.Header.Set("Origin", from)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if session != "" {
			req.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	if call(create, origin, "", apiToken, "{}").Code != 401 || call(create, "https://other.test", cookie, "", "{}").Code != 403 || call(create, origin, "", "", "{}").Code != 401 {
		t.Fatal("portal boundary")
	}
	makeLink := func() string {
		rec := call(create, origin, cookie, "", "{}")
		var reply struct {
			Link    string
			Expires time.Time
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &reply) != nil || !strings.HasPrefix(reply.Link, origin+"/#pair=") || time.Until(reply.Expires) > 10*time.Minute || time.Until(reply.Expires) < 9*time.Minute {
			t.Fatal("invalid portal response")
		}
		code := strings.TrimPrefix(reply.Link, origin+"/#pair=")
		raw, err := os.ReadFile(filepath.Join(s.store.dir, "state.json"))
		if err != nil || len(code) != 14 || strings.Contains(string(raw), strings.ReplaceAll(code, "-", "")) || strings.Contains(string(raw), code) {
			t.Fatal("invalid code storage")
		}
		return fmt.Sprintf(`{"code":%q}`, code)
	}
	old, body := makeLink(), makeLink()
	if call(pair, "", "", "", old).Code != 401 || call("/api/auth/login", origin, "", "", body).Code != 401 || call(pair, origin, "", "", body).Code != 403 {
		t.Fatal("replacement, browser login or origin restriction failed")
	}
	results := make(chan int, 2)
	for range 2 {
		go func() { results <- call(pair, "", "", "", body).Code }()
	}
	a, b := <-results, <-results
	if !(a == 200 && b == 401 || a == 401 && b == 200) {
		t.Fatalf("parallel exchange: %d %d", a, b)
	}
	expired := makeLink()
	if err := s.store.access(func(st *state) error {
		st.Tokens[0].DeployPairExpires = time.Now().Add(-time.Minute)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	if call(pair, "", "", "", expired).Code != 401 {
		t.Fatal("accepted expired code")
	}
	pending := makeLink()
	if call("/api/portal/logout", origin, cookie, "", "{}").Code != 200 || call(pair, "", "", "", pending).Code != 401 {
		t.Fatal("logout did not invalidate pending link")
	}
}
