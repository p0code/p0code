package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestBuildUpload(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}, builds: newBuilds()}
	var token string
	if err := s.store.access(func(st *state) error {
		st.Config = config{TLS: true, Admin: "admin"} // no base domain, so the deploy step fails
		_, token = issue(st, "p0code", false)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var gotArgs, removed []string
	var gotBody string
	failBuild := false
	var duringBuild func()
	s.docker.build = func(_ context.Context, input io.Reader, bin string, args ...string) ([]byte, error) {
		body, _ := io.ReadAll(input)
		mu.Lock()
		if duringBuild != nil {
			duringBuild()
		}
		defer mu.Unlock()
		gotArgs, gotBody = append([]string{bin}, args...), string(body)
		if failBuild {
			return []byte("step 1\nnpm ERR! missing script: build\n"), errors.New("exit status 1")
		}
		return []byte("built\n"), nil
	}
	s.docker.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		removed = append(removed, strings.Join(args, " "))
		return nil, nil
	}
	h := s.handler()
	call := func(method, query, bearer, env string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "https://admin.apps.example.com"+buildPath+query, strings.NewReader("TARBALL"))
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if env != "" {
			req.Header.Set("X-Deploy-Env", env)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	settle := func(image string) buildView {
		t.Helper()
		for range 200 {
			if v, ok := s.builds.find(image); ok && (v.State == "ready" || v.State == "failed") {
				return v
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("build %s never finished", image)
		return buildView{}
	}
	for _, bearer := range []string{"", "wrong"} {
		if rec := call("POST", "?name=web", bearer, ""); rec.Code != 401 {
			t.Fatalf("token %q: %d", bearer, rec.Code)
		}
	}
	for _, query := range []string{"?name=Web", "?name=web&dockerfile=../Dockerfile", "?name=web&dockerfile=/etc/passwd"} {
		if rec := call("POST", query, token, ""); rec.Code != 400 {
			t.Fatalf("%s: %d", query, rec.Code)
		}
	}
	if rec := call("POST", "?name=web", token, "not base64"); rec.Code != 400 {
		t.Fatalf("bad env header: %d", rec.Code)
	}
	env := base64.StdEncoding.EncodeToString([]byte(`{"API_KEY":"secret"}`))
	rec := call("POST", "?name=web&dockerfile=.p0code/Dockerfile", token, env)
	var started buildView
	if rec.Code != 202 || json.Unmarshal(rec.Body.Bytes(), &started) != nil || !strings.HasPrefix(started.Image, "p0s-build/web:") {
		t.Fatalf("build: %d %s", rec.Code, rec.Body)
	}
	done := settle(started.Image)
	mu.Lock()
	if gotBody != "TARBALL" || !slices.Contains(gotArgs, ".p0code/Dockerfile") || !slices.Contains(gotArgs, started.Image) || gotArgs[len(gotArgs)-1] != "-" {
		t.Fatalf("build call: %v %q", gotArgs, gotBody)
	}
	if done.State != "failed" || !strings.Contains(done.Error, "base-domain") || !slices.Contains(removed, "image rm -- "+started.Image) {
		t.Fatalf("deploy step: %+v, %v", done, removed)
	}
	failBuild = true
	mu.Unlock()
	if rec := call("GET", "?image="+started.Image, token, ""); rec.Code != 200 {
		t.Fatalf("status: %d", rec.Code)
	}
	if rec := call("GET", "?image=p0s-build/web:1", token, ""); rec.Code != 404 {
		t.Fatalf("unknown build: %d", rec.Code)
	}
	if rec := call("GET", "?image="+started.Image, "", ""); rec.Code != 401 {
		t.Fatalf("unauthenticated status: %d", rec.Code)
	}
	rec = call("POST", "?name=web", token, "")
	if json.Unmarshal(rec.Body.Bytes(), &started) != nil {
		t.Fatal(rec.Body)
	}
	if done := settle(started.Image); done.State != "failed" || !strings.Contains(done.Output, "missing script: build") {
		t.Fatalf("failed build: %+v", done)
	}
	if err := s.store.access(func(st *state) error {
		st.Apps = map[string]app{"blog": {Current: revision{Image: "ghcr.io/me/blog:1"}}}
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	if rec := call("POST", "?name=blog", token, ""); rec.Code != 409 || !strings.Contains(rec.Body.String(), "ghcr.io/me/blog:1") {
		t.Fatalf("taking over a registry app: %d %s", rec.Code, rec.Body)
	}
	// A registry app deployed under the name while the upload builds is still left alone.
	mu.Lock()
	failBuild = false
	duringBuild = func() {
		if err := s.store.access(func(st *state) error {
			st.Apps["shop"] = app{Current: revision{Image: "ghcr.io/me/shop:1"}}
			return s.store.save(st)
		}); err != nil {
			t.Error(err)
		}
	}
	mu.Unlock()
	rec = call("POST", "?name=shop", token, "")
	if json.Unmarshal(rec.Body.Bytes(), &started) != nil {
		t.Fatal(rec.Body)
	}
	if done := settle(started.Image); done.State != "failed" || !strings.Contains(done.Error, "ghcr.io/me/shop:1") {
		t.Fatalf("registry app appearing mid-build: %+v", done)
	}
}

func TestBuiltImagesSkipPullAndArePruned(t *testing.T) {
	var calls []string
	d := docker{run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		switch {
		case args[0] == "image" && args[1] == "inspect":
			return []byte(`[{"Id":"sha256:` + strings.Repeat("a", 64) + `","Config":{"ExposedPorts":{"3000/tcp":{}}}}]`), nil
		case args[0] == "image" && args[1] == "ls":
			return []byte("p0s-build/web:1\np0s-build/web:2\np0s-build/web:3\n"), nil
		}
		return nil, nil
	}}
	r := revision{Image: "p0s-build/web:3"}
	if err := d.image(context.Background(), &r); err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(calls, func(c string) bool { return strings.HasPrefix(c, "pull") }) || r.Port != 3000 {
		t.Fatalf("built image: %v, port %d", calls, r.Port)
	}
	calls = nil
	service{docker: d}.pruneBuilds(context.Background(), "web", "p0s-build/web:3", "p0s-build/web:2")
	if !slices.Contains(calls, "image rm -- p0s-build/web:1") || slices.Contains(calls, "image rm -- p0s-build/web:2") || slices.Contains(calls, "image rm -- p0s-build/web:3") {
		t.Fatalf("prune: %v", calls)
	}
	// A build waiting to deploy keeps its image even when neither revision uses it yet.
	calls = nil
	b := newBuilds()
	b.add(&buildView{Image: "p0s-build/web:1", Name: "web", State: "deploying"})
	service{docker: d, builds: b}.pruneBuilds(context.Background(), "web", "p0s-build/web:3")
	if slices.Contains(calls, "image rm -- p0s-build/web:1") || !slices.Contains(calls, "image rm -- p0s-build/web:2") {
		t.Fatalf("prune with a build in flight: %v", calls)
	}
}

func TestLiveBuildLogsAndRecovery(t *testing.T) {
	st := store{dir: t.TempDir()}
	var token, session string
	if err := st.access(func(state *state) error {
		state.Config = config{TLS: true, Admin: "admin", BaseDomain: "apps.example.com"}
		_, token = issue(state, "client", false)
		_, session = issue(state, "portal", true)
		return st.save(state)
	}); err != nil {
		t.Fatal(err)
	}
	b := newBuilds()
	s := service{store: st, builds: b}
	handler := s.handler()
	v := &buildView{Image: "p0s-build/web:1", Name: "web", State: "building", At: time.Now().UTC()}
	if err := b.add(v); err != nil {
		t.Fatal(err)
	}
	input, send := io.Pipe()
	defer input.Close()
	defer send.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wrote := make(chan struct{})
	writer := signalBuildLog{writer: buildLogWriter{b, v, cancel}, wrote: wrote}
	ctx = context.WithValue(ctx, buildLogKey{}, writer)
	done := make(chan error, 1)
	go func() {
		_, err := runWithInput(ctx, input, "sh", "-c", "printf 'building now\\n'; cat >/dev/null")
		done <- err
	}()
	<-wrote
	// A deployment holds this lock while it starts a container. Log reads must still finish.
	unlock, err := lockFile(filepath.Join(st.dir, "state.lock"), syscall.LOCK_EX)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{buildPath + "?image=" + v.Image, "/api/portal/builds?image=" + v.Image, "/api/portal/builds?name=web"} {
		req := httptest.NewRequest("GET", "https://admin.apps.example.com"+path, nil)
		if strings.HasPrefix(path, buildPath) {
			req.Header.Set("Authorization", "Bearer "+token)
		} else {
			req.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		}
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, req)
		if reply.Code != 200 || !strings.Contains(reply.Body.String(), "building now") {
			t.Fatalf("%s: %d %s", path, reply.Code, reply.Body)
		}
	}
	unlock()
	send.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := b.add(&buildView{Image: "p0s-build/web:2", Name: "web", State: "queued"}); !errors.Is(err, errBuildBusy) {
		t.Fatalf("concurrent deployment: %v", err)
	}
	restarted := newBuilds()
	if err := restarted.initialize(st); err != nil {
		t.Fatal(err)
	}
	restored, ok := restarted.find(v.Image)
	if !ok || restored.State != "failed" || !strings.Contains(restored.Error, "restarted") || !strings.Contains(restored.Output, "building now") {
		t.Fatalf("lost interrupted build: %+v", restored)
	}
	if err := b.update(v, func(v *buildView) { v.State, v.Error = "failed", "broken Dockerfile" }); err != nil {
		t.Fatal(err)
	}
	finished := newBuilds()
	if err := finished.initialize(st); err != nil {
		t.Fatal(err)
	}
	restored, _ = finished.find(v.Image)
	if restored.Error != "broken Dockerfile" {
		t.Fatalf("lost failure: %+v", restored)
	}
	info, err := os.Stat(filepath.Join(st.dir, "builds.json"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("log permissions: %v %v", info, err)
	}
	req := httptest.NewRequest("GET", "https://admin.apps.example.com/api/portal/builds", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	reply := httptest.NewRecorder()
	handler.ServeHTTP(reply, req)
	if reply.Code != 401 {
		t.Fatalf("portal accepted deploy token: %d", reply.Code)
	}
}

type signalBuildLog struct {
	writer io.Writer
	wrote  chan struct{}
}

func (w signalBuildLog) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	close(w.wrote)
	return n, err
}
