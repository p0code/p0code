package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime/pprof"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// fakeDocker keeps created containers, their published ports and their state in memory.
type fakeDocker struct {
	mu         sync.Mutex
	containers map[string]*fakeContainer
	next       int
	down       bool
	calls      []string
	fail       func(args []string) error
}

type fakeContainer struct {
	app, status string
	port, host  int
	mounts      []string
	public      []string
}

func (f *fakeDocker) add(app, status string, host int) string {
	f.next++
	id := fmt.Sprintf("%064x", f.next)
	f.containers[id] = &fakeContainer{app: app, status: status, port: 80, host: host}
	return id
}

func (f *fakeDocker) run(_ context.Context, bin string, args ...string) ([]byte, error) {
	if bin == "caddy" {
		return []byte("{}"), nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		return []byte("Cannot connect to the Docker daemon"), errors.New("exit status 1")
	}
	id := args[len(args)-1]
	f.calls = append(f.calls, args[0]+" "+id)
	if f.fail != nil {
		if err := f.fail(args); err != nil {
			return nil, err
		}
	}
	c := f.containers[id]
	switch args[0] {
	case "ps":
		var ids []string
		for id := range f.containers {
			ids = append(ids, id)
		}
		return []byte(strings.Join(ids, "\n")), nil
	case "image":
		return fmt.Appendf(nil, `[{"Id":"sha256:%s","Config":{"ExposedPorts":{"80/tcp":{}}}}]`, strings.Repeat("c", 64)), nil
	case "create":
		publish := strings.Split(args[slices.Index(args, "--publish")+1], ":")
		host, _ := strconv.Atoi(publish[1])
		app := strings.TrimPrefix(args[slices.IndexFunc(args, func(a string) bool { return strings.HasPrefix(a, labelPrefix+"app=") })], labelPrefix+"app=")
		id := f.add(app, "created", host)
		for i, arg := range args {
			if arg == "--mount" {
				f.containers[id].mounts = append(f.containers[id].mounts, args[i+1])
			}
			if arg == "--publish" && !strings.HasPrefix(args[i+1], "127.0.0.1:") {
				f.containers[id].public = append(f.containers[id].public, args[i+1])
			}
		}
		return []byte(id), nil
	case "container", "start", "stop", "restart":
		if c == nil {
			return []byte("Error response from daemon: No such container: " + id), errors.New("exit status 1")
		}
	}
	switch args[0] {
	case "container":
		return fmt.Appendf(nil, `[{"Id":%q,"State":{"Status":%q,"Health":{"Status":"healthy"}},"Config":{"Labels":{"dev.p0code.deploy.app":%q}},
			"HostConfig":{"PortBindings":{"80/tcp":[{"HostPort":"%d"}]}},
			"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"%d"}]}}}]`, id, c.status, c.app, c.host, c.host), nil
	case "start", "restart":
		for other, o := range f.containers {
			if other != id && o.status == "running" && slices.ContainsFunc(o.mounts, func(m string) bool { return slices.Contains(c.mounts, m) }) {
				panic("two containers run on the same volume")
			}
			if other != id && o.status == "running" && slices.ContainsFunc(o.public, func(p string) bool { return slices.Contains(c.public, p) }) {
				panic("two containers publish the same public port")
			}
		}
		c.status = "running"
	case "stop":
		c.status = "exited"
	case "rm":
		delete(f.containers, id)
	}
	return nil, nil
}

func reliabilityService(t *testing.T) (service, *fakeDocker) {
	t.Helper()
	f := &fakeDocker{containers: map[string]*fakeContainer{}}
	s := service{store: store{dir: t.TempDir()}, docker: docker{run: f.run}, listen: defaultListen, builds: newBuilds(), routes: new(sync.Map)}
	s.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
		if bin != "caddy" || args[0] != "adapt" {
			return f.run(ctx, bin, args...)
		}
		data, err := os.ReadFile(filepath.Join(s.store.dir, "routes"))
		var routes []map[string]any
		for _, m := range regexp.MustCompile(`(?m)^(?:http://)?([a-z., ]+) \{$`).FindAllStringSubmatch(string(data), -1) {
			routes = append(routes, map[string]any{"match": []any{map[string]any{"host": strings.Split(m[1], ", ")}}})
		}
		out, _ := json.Marshal(map[string]any{"apps": map[string]any{"http": map[string]any{"servers": map[string]any{"a": map[string]any{"routes": routes}}}}})
		return out, err
	}
	snippet := filepath.Join(s.store.dir, "routes")
	if err := os.WriteFile(snippet, []byte("# old\n"), 0600); err != nil {
		t.Fatal(err)
	}
	image := revision{Image: "nginx", ImageID: "sha256:" + strings.Repeat("c", 64), Port: 80}
	if err := s.store.save(&state{
		Config:  config{BaseDomain: "example.test"},
		Snippet: snippet,
		Apps: map[string]app{
			"one": {ID: f.add("one", "running", 32768), Subdomain: "one", Current: image},
			"two": {ID: f.add("two", "running", 32769), Subdomain: "two", Current: image},
		},
	}); err != nil {
		t.Fatal(err)
	}
	return s, f
}

func (s service) testAction(name, action string) error {
	return s.store.access(func(st *state) error { return s.action(context.Background(), st, name, action) })
}

func (s service) testApply(t *testing.T) string {
	t.Helper()
	if err := s.store.access(func(st *state) error { return s.apply(context.Background(), st) }); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(s.store.dir, "routes"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestCookieRewriteNeverHasEmptyReplacement(t *testing.T) {
	s, _ := reliabilityService(t)
	old := " header_up Cookie \"pattern\" \"\"\n"
	if err := os.WriteFile(filepath.Join(s.store.dir, "routes"), []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	// The daemon applies routes at startup, so an upgrade replaces the old directives.
	routes := s.testApply(t)
	if strings.Contains(routes, `""`) || strings.Count(routes, `=[^;]*" "$9"`) != 2 || strings.Count(routes, `=.*$" "$9"`) != 2 {
		t.Fatal(routes)
	}
}

func TestMissingBuildxNamesThePackage(t *testing.T) {
	s, _ := reliabilityService(t)
	for output, named := range map[string]bool{
		"unknown flag: --progress\n": true,
		"ERROR: BuildKit is enabled but the buildx component is missing or broken": true,
		"npm ERR! missing script: build":                                           false,
	} {
		s.docker.build = func(context.Context, io.Reader, string, ...string) ([]byte, error) {
			return []byte(output), errors.New("exit status 125")
		}
		upload := filepath.Join(t.TempDir(), "context")
		if err := os.WriteFile(upload, nil, 0600); err != nil {
			t.Fatal(err)
		}
		v := &buildView{Image: "p0s-build/web:1", Name: "web", State: "queued"}
		s.runBuild(v, upload, "Dockerfile", nil, nil, nil)
		if v.State != "failed" || strings.Contains(v.Error, "apt-get install docker-buildx") != named {
			t.Fatalf("%q: %+v", output, v)
		}
	}
}

func TestMcpAcceptsProxiedHost(t *testing.T) {
	s, token := tokenService(t)
	server := httptest.NewServer(s.handler())
	defer server.Close()
	for _, test := range []struct {
		bearer string
		status int
	}{{token, 200}, {"wrong", 401}} {
		body := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
		req, _ := http.NewRequest("POST", server.URL+mcpPath, strings.NewReader(body))
		req.Host = "deploy.apps.example.com"
		req.Header.Set("Authorization", "Bearer "+test.bearer)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != test.status {
			t.Fatalf("status %d, want %d", res.StatusCode, test.status)
		}
	}
}

func TestAnonymousRequestsDoNotWaitForState(t *testing.T) {
	s, _ := reliabilityService(t)
	server := httptest.NewServer(s.handler())
	defer server.Close()
	unlock, err := lockFile(filepath.Join(s.store.dir, "state.lock"), syscall.LOCK_EX)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	client := http.Client{Timeout: 3 * time.Second}
	for _, route := range []string{"POST " + appPath, "POST " + appPath + "/one/actions", "GET " + providerPath, "POST " + providerPath} {
		method, path, _ := strings.Cut(route, " ")
		req, _ := http.NewRequest(method, server.URL+path, strings.NewReader("{}"))
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s waited for the lock: %v", route, err)
		}
		res.Body.Close()
		if res.StatusCode != 401 {
			t.Fatalf("%s: %d", route, res.StatusCode)
		}
	}
}

func TestLockWaitersShareOneThread(t *testing.T) {
	db := store{dir: t.TempDir()}
	path := filepath.Join(db.dir, "state.lock")
	// A separate descriptor stands in for the CLI, which locks from another process.
	unlock, err := lockFile(path, syscall.LOCK_EX)
	if err != nil {
		t.Fatal(err)
	}
	before := pprof.Lookup("threadcreate").Count()
	const waiters = 200
	var done sync.WaitGroup
	var mu sync.Mutex
	inside, finished := 0, 0
	for range waiters {
		done.Go(func() {
			if err := db.access(func(*state) error {
				mu.Lock()
				inside++
				if inside != 1 {
					t.Error("two writers held the state lock")
				}
				mu.Unlock()
				mu.Lock()
				inside--
				finished++
				mu.Unlock()
				return nil
			}); err != nil {
				t.Error(err)
			}
		})
	}
	time.Sleep(300 * time.Millisecond)
	if grown := pprof.Lookup("threadcreate").Count() - before; grown > 50 {
		t.Errorf("%d waiters created %d threads", waiters, grown)
	}
	mu.Lock()
	if finished != 0 {
		t.Error("a writer ignored the lock held elsewhere")
	}
	mu.Unlock()
	unlock()
	done.Wait()
}

func TestHostPortsAreExplicitAndUnclaimed(t *testing.T) {
	s, f := reliabilityService(t)
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	claimed := map[int]bool{}
	for port := firstAppPort; port <= lastAppPort; port++ {
		claimed[port] = port > firstAppPort+2
	}
	// Leave three ports: one belongs to a stopped container, one to a rollback revision.
	f.add("stopped", "exited", firstAppPort)
	claimed[firstAppPort+1] = false
	st := state{Apps: map[string]app{"old": {Previous: &revision{HostPort: firstAppPort + 1}}}}
	for port := range st.fixedPorts() {
		claimed[port] = true
	}
	port, err := s.docker.freePort(context.Background(), claimed)
	if err != nil || port != firstAppPort+2 {
		t.Fatalf("port %d, %v", port, err)
	}
	busy, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Skip("port in use on this machine")
	}
	defer busy.Close()
	if port, err := s.docker.freePort(context.Background(), claimed); err == nil {
		t.Fatalf("chose port %d, which another process holds", port)
	}
}

func TestRedeployAndRollbackPublishStablePorts(t *testing.T) {
	s, f := reliabilityService(t)
	host := func() int {
		st, err := s.store.read()
		if err != nil {
			t.Fatal(err)
		}
		if st.Apps["one"].Current.HostPort != 0 {
			t.Fatal("automatic port saved as a fixed port, which blocks the next redeploy")
		}
		return f.containers[st.Apps["one"].ID].host
	}
	seen := map[int]bool{}
	for _, action := range []string{"redeploy", "redeploy", "rollback", "rollback"} {
		if err := s.testAction("one", action); err != nil {
			t.Fatalf("%s: %v", action, err)
		}
		port := host()
		if port < firstAppPort || port > lastAppPort {
			t.Fatalf("%s published %d", action, port)
		}
		seen[port] = true
	}
	if len(seen) < 2 {
		t.Fatal("replacement reused the port of the container it replaced")
	}
}

func TestServiceStaysUpWithoutDockerOrCaddy(t *testing.T) {
	unit, err := os.ReadFile("scripts/p0server.service")
	if err != nil {
		t.Fatal(err)
	}
	// Requires= stops p0server with Docker or Caddy and nothing starts it again.
	if strings.Contains(string(unit), "\nRequires=") || !regexp.MustCompile(`(?m)^Wants=.*docker\.service caddy\.service`).Match(unit) {
		t.Fatal(string(unit))
	}
}

func TestDeletedContainerCanBeReplacedOrRemoved(t *testing.T) {
	for _, action := range []string{"redeploy", "rollback", "deploy", "remove"} {
		t.Run(action, func(t *testing.T) {
			s, f := reliabilityService(t)
			if action == "rollback" {
				if err := s.testAction("one", "redeploy"); err != nil {
					t.Fatal(err)
				}
			}
			st, _ := s.store.read()
			delete(f.containers, st.Apps["one"].ID)
			if err := s.testAction("one", "start"); err == nil || !strings.Contains(err.Error(), "Redeploy the app") {
				t.Fatalf("start: %v", err)
			}
			detail, err := s.appDetail(context.Background(), &st, "one")
			if err != nil || detail.App.State != "dead" || detail.Error == nil {
				t.Fatalf("panel cannot show the app: %+v %v", detail, err)
			}
			if action == "deploy" {
				err = s.store.access(func(st *state) error {
					return s.deploy(context.Background(), st, deployInput{Name: "one", Source: source{Kind: "image", Image: "nginx"}})
				})
			} else {
				err = s.testAction("one", action)
			}
			if err != nil {
				t.Fatal(err)
			}
			st, _ = s.store.read()
			a, exists := st.Apps["one"]
			if exists == (action == "remove") || exists && f.containers[a.ID].status != "running" {
				t.Fatalf("after %s: %+v", action, a)
			}
		})
	}
}

func TestRoutesSurviveBriefDockerFailure(t *testing.T) {
	s, f := reliabilityService(t)
	if err := s.testAction("one", "redeploy"); err != nil {
		t.Fatal(err)
	}
	st, _ := s.store.read()
	id := st.Apps["one"].ID
	stable := fmt.Sprintf("reverse_proxy 127.0.0.1:%d ", f.containers[id].host)
	f.down = true
	routes := s.testApply(t)
	if !strings.Contains(routes, stable) {
		t.Fatalf("running app lost its route:\n%s", routes)
	}
	// Docker may already have given an automatic port to another container.
	if strings.Contains(routes, ":32769") {
		t.Fatal("kept a route to a port Docker can reassign")
	}
	s.routes.Store(id, knownRoute{f.containers[id].host, time.Now().Add(-2 * routeGrace)})
	if strings.Contains(s.testApply(t), stable) {
		t.Fatal("kept a route after Docker stayed unavailable")
	}
	f.down = false
	if !strings.Contains(s.testApply(t), stable) {
		t.Fatal("route did not come back")
	}
	delete(f.containers, id)
	if strings.Contains(s.testApply(t), stable) {
		t.Fatal("kept a route to a deleted container")
	}
}

func TestPairingLimitIsPerClient(t *testing.T) {
	s, _ := reliabilityService(t)
	h := s.handler()
	attempt := func(address string) int {
		req := httptest.NewRequest("POST", "/api/auth/pair", strings.NewReader(`{"code":"NOPE"}`))
		req.Header.Set("X-Real-IP", address)
		req.Header.Set("X-Forwarded-For", "203.0.113."+strconv.Itoa(time.Now().Nanosecond()%250))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	for range 20 {
		attempt("198.51.100.1")
		attempt("2001:db8::1")
	}
	for address, want := range map[string]int{"198.51.100.1": 429, "2001:db8::2": 429, "198.51.100.2": 401, "2001:db8:0:1::1": 401} {
		if got := attempt(address); got != want {
			t.Errorf("%s: %d, want %d", address, got, want)
		}
	}
	st := authState()
	routes := string(s.snippet(context.Background(), &st, ""))
	if !strings.Contains(routes, "header_up X-Real-IP {remote_host}") {
		t.Fatal("Caddy does not set the client address:\n" + routes)
	}
}

func TestDockerWarningsAreNotResults(t *testing.T) {
	bin := t.TempDir()
	id := strings.Repeat("a", 64)
	script := "#!/bin/sh\necho 'WARNING: platform mismatch' >&2\n[ \"$1\" != fail ] || exit 1\necho " + id + "\n"
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	created, err := docker{run: run}.create(context.Background(), t.TempDir(), "web", app{Current: revision{ImageID: "sha256:x"}}, nil)
	if err != nil || created != id {
		t.Fatalf("%q, %v", created, err)
	}
	out, err := run(context.Background(), "docker", "fail")
	if err == nil || !strings.Contains(string(out), "platform mismatch") {
		t.Fatalf("failure lost its diagnostics: %q", out)
	}
	out, _ = run(context.Background(), "docker", "logs", "x")
	lines := bufio.NewScanner(strings.NewReader(string(out)))
	if !lines.Scan() || !strings.Contains(lines.Text(), "WARNING") || !lines.Scan() {
		t.Fatalf("container logs lost a stream: %q", out)
	}
}

func TestMcpTokenEndsWithItsAdministrator(t *testing.T) {
	s, _ := reliabilityService(t)
	st := authState()
	st.Admins = adminList{Emails: []string{"admin@example.com", "kept@example.com"}}
	tokens := map[string]string{}
	h := s.handler()
	sessions := map[string]string{}
	for _, email := range []string{"admin@example.com", "kept@example.com", ""} {
		_, sessions[email] = issue(&st, "oauth", true)
		st.Tokens[len(st.Tokens)-1].Email = email
	}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	origin := st.Config.url(st.Config.Admin)
	for email, session := range sessions {
		req := httptest.NewRequest("POST", origin+"/api/portal/mcp-tokens", strings.NewReader(`{"label":"client"}`))
		req.Header.Set("Origin", origin)
		req.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var reply struct{ Token string }
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &reply) != nil {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		tokens[email] = reply.Token
	}
	st, err := s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	st.revokeAdmins(st.Provider, adminList{Emails: []string{"kept@example.com"}})
	// A token from a pair-code session has no owner and must not disappear silently.
	for email, want := range map[string]bool{"admin@example.com": false, "kept@example.com": true, "": true} {
		req := httptest.NewRequest("POST", mcpPath, nil)
		req.Header.Set("Authorization", "Bearer "+tokens[email])
		if got := mcpTokenAllowed(req, &st); got != want {
			t.Errorf("token of %q allowed=%v, want %v", email, got, want)
		}
	}
}

func TestAddressChangeEndsPanelSessions(t *testing.T) {
	s, _ := reliabilityService(t)
	var session, deploy, client string
	if err := s.store.access(func(st *state) error {
		st.Config.TLS, st.Config.Admin = true, "admin"
		_, session = issue(st, "paired", true)
		_, deploy = issue(st, "deploy", false)
		_, client = issue(st, "client", false)
		st.Tokens[len(st.Tokens)-1].Hash = mcpHashPrefix + digest(client)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	check := func(want bool) {
		t.Helper()
		st, err := s.store.read()
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("GET", "https://admin.example.test/", nil)
		req.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		if valid, _ := authorized(req, &st); valid != want {
			t.Fatalf("session valid=%v, want %v", valid, want)
		}
		req = httptest.NewRequest("GET", "/", nil)
		req.Header.Set("Authorization", "Bearer "+deploy)
		if valid, _ := authorized(req, &st); !valid {
			t.Fatal("deploy token ended")
		}
		req.Header.Set("Authorization", "Bearer "+client)
		if !mcpTokenAllowed(req, &st) {
			t.Fatal("MCP token ended")
		}
	}
	set := func(value string) {
		t.Helper()
		if err := s.configCLI([]string{"set", "base-domain", value}); err != nil {
			t.Fatal(err)
		}
	}
	set("example.test")
	check(true)
	set("other.test")
	set("example.test")
	check(false)
}

func TestRollingCutoverProtectsLastImage(t *testing.T) {
	for _, scenario := range []string{"success", "pin", "route", "reload"} {
		t.Run(scenario, func(t *testing.T) {
			s, f := reliabilityService(t)
			old := s.testApp(t, "one")
			old.Current.ImageID = "sha256:" + strings.Repeat("a", 64)
			old.Previous = &revision{Image: "nginx", ImageID: "sha256:" + strings.Repeat("b", 64)}
			if err := s.store.access(func(st *state) error { st.Apps["one"] = old; return s.store.save(st) }); err != nil {
				t.Fatal(err)
			}
			before := s.testApply(t)
			switched, pinned, stopped, removedPrevious := false, false, false, false
			repo := s.rollbackRepository("one")
			s.docker.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				id := args[len(args)-1]
				if args[0] == "image" {
					switch args[1] {
					case "tag":
						if scenario == "pin" {
							return nil, errors.New("no space")
						}
						if args[len(args)-2] != old.Current.ImageID || id != repo+":"+strings.Repeat("a", 64) {
							t.Fatal("wrong pin", args)
						}
						pinned = true
						if scenario == "route" {
							for k, c := range f.containers {
								if k != old.ID && c.app == "one" {
									c.status = "exited"
								}
							}
						}
					case "ls":
						if id == repo {
							return []byte(strings.Repeat("b", 64) + " " + old.Previous.ImageID + "\n" + strings.Repeat("a", 64) + " " + old.Current.ImageID + "\n"), nil
						}
					case "rm":
						if id != repo+":"+strings.Repeat("b", 64) {
							t.Fatal("removed the wrong image", args)
						}
						removedPrevious = true
					}
				}
				if args[0] == "stop" && id == old.ID {
					if !switched || s.testApp(t, "one").ID == old.ID {
						t.Fatal("retired old app before committing the route")
					}
					unlock, err := lockFile(filepath.Join(s.store.dir, "state.lock"), syscall.LOCK_EX|syscall.LOCK_NB)
					if err != nil {
						t.Fatal("draining blocked other apps", err)
					}
					unlock()
					stopped = true
				}
				if args[0] == "rm" && id == old.ID && !stopped {
					t.Fatal("skipped graceful shutdown")
				}
				return f.run(ctx, bin, args...)
			}
			caddy := s.run
			reloadAttempted := false
			s.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				if args[0] == "reload" && !reloadAttempted {
					reloadAttempted = true
					if scenario == "reload" {
						return nil, errors.New("reload failed")
					}

					if !pinned || f.containers[old.ID].status != "running" {
						t.Fatal("old version must be recoverable and running during cutover")
					}
					switched = true
				}
				return caddy(ctx, bin, args...)
			}
			err := s.testAction("one", "redeploy")
			live := s.testApp(t, "one")
			if scenario != "success" {
				routes, _ := os.ReadFile(filepath.Join(s.store.dir, "routes"))
				if err == nil || switched || stopped || removedPrevious || live.ID != old.ID || len(f.containers) != 2 || string(routes) != before {
					t.Fatalf("lost prior deployment: %v %v", err, f.calls)
				}
				return
			}
			if err != nil || !stopped || !removedPrevious || live.Previous.ImageID != old.Current.ImageID || f.containers[old.ID] != nil {
				t.Fatal("did not rotate exactly one release", err, f.calls)
			}
		})
	}
}
