package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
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
	"testing/synctest"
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
	if done.State != "failed" || done.FailedStage != "deploying" || !strings.Contains(done.Error, "base-domain") || !slices.Contains(removed, "image rm -- "+started.Image) {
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
	if done := settle(started.Image); done.State != "failed" || done.FailedStage != "building" || !strings.Contains(done.Output, "missing script: build") {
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

func TestSourceBuildStorage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, docker := reliabilityService(t)
		var token string
		if err := s.store.access(func(st *state) error {
			_, token = issue(st, "p0code", false)
			return s.store.save(st)
		}); err != nil {
			t.Fatal(err)
		}
		changeDuringBuild := false
		s.docker.build = func(context.Context, io.Reader, string, ...string) ([]byte, error) {
			if changeDuringBuild {
				return nil, s.store.access(func(st *state) error {
					return s.setStorage(context.Background(), st, "web", []string{"/other"})
				})
			}
			return nil, nil
		}
		h := s.handler()
		post := func(path, header, bearer string, status int) {
			t.Helper()
			req := httptest.NewRequest("POST", buildPath+path+"?name=web", strings.NewReader("tarball"))
			req.Header.Set("Authorization", "Bearer "+bearer)
			if header != "" {
				req.Header.Set("X-Deploy-Storage", header)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			// Let the worker take the build slot, then advance the fake clock
			// through container readiness by waiting for it to release the slot.
			synctest.Wait()
			s.builds.slot <- struct{}{}
			<-s.builds.slot
			synctest.Wait()
			if w.Code != status {
				t.Fatalf("upload: got %d, want %d: %s", w.Code, status, w.Body)
			}
		}
		read := func(name string) []string {
			t.Helper()
			req := httptest.NewRequest("GET", appPath+"/"+name, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			var detail appDetailView
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &detail) != nil || detail.App.Storage == nil {
				t.Fatalf("missing storage in status: %d %s", w.Code, w.Body)
			}
			return detail.App.Storage
		}
		encode := func(value string) string { return base64.StdEncoding.EncodeToString([]byte(value)) }
		const route = "/with-storage"
		data := encode(`["/data"]`)
		post(route, data, "wrong", 401)
		post("", data, token, 400)
		for _, header := range []string{"", "!", encode("null"), encode("[]"), encode(`["/proc"]`), encode(`["/data","/data/logs"]`)} {
			post(route, header, token, 400)
		}
		if len(read("one")) != 0 {
			t.Fatal("unexpected folders on an app without storage")
		}
		for _, upload := range []struct{ path, header string }{{route, data}, {route, data}, {"", ""}} {
			post(upload.path, upload.header, token, 202)
			if v := s.builds.list("web")[0]; v.State != "ready" {
				t.Fatalf("deploy: %+v", v)
			}
			a := s.testApp(t, "web")
			mounts := docker.containers[a.ID].mounts
			if !slices.Equal(read("web"), []string{"/data"}) || len(mounts) != 1 || !strings.Contains(mounts[0], "target=/data,") {
				t.Fatalf("%+v lost storage: status=%v mounts=%v", upload, read("web"), mounts)
			}
		}
		post(route, encode(`["/other"]`), token, 409)
		changeDuringBuild = true
		post(route, data, token, 202)
		if v := s.builds.list("web")[0]; v.FailedStage != "deploying" || !strings.Contains(v.Error, "storage") || !slices.Equal(read("web"), []string{"/other"}) {
			t.Fatalf("build overwrote the panel's storage change: %+v", v)
		}
	})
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
	r := revision{Image: "p0s-build/web:3", PortAutomatic: true}
	if err := d.image(context.Background(), &r); err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(calls, func(c string) bool { return strings.HasPrefix(c, "pull") }) || r.Port != 3000 {
		t.Fatalf("built image: %v, port %d", calls, r.Port)
	}
	r.PortAutomatic, r.Env = true, map[string]string{"PORT": "4100"}
	if err := d.inspectImage(context.Background(), r.ImageID, &r); err != nil || r.Port != 4100 {
		t.Fatalf("automatic PORT change: port=%d err=%v", r.Port, err)
	}
	r.PortAutomatic, r.Port = false, 8080
	if err := d.inspectImage(context.Background(), r.ImageID, &r); err != nil || r.Port != 8080 {
		t.Fatalf("explicit port overridden: port=%d err=%v", r.Port, err)
	}
	r.Port = 0
	if err := d.inspectImage(context.Background(), r.ImageID, &r); err != nil || r.Port != 0 {
		t.Fatalf("legacy portless revision inferred PORT or EXPOSE: port=%d err=%v", r.Port, err)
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
	calls = nil
	service{docker: d}.pruneKept(context.Background(), &state{Apps: map[string]app{"other": {Previous: &revision{Image: "p0s-build/web:1"}}}}, "web")
	if slices.Contains(calls, "image rm -- p0s-build/web:1") {
		t.Fatalf("prune discarded another app's rollback image: %v", calls)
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
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	wrote := make(chan struct{})
	writer := &signalBuildLog{writer: buildLogWriter{b, v, cancel}, wrote: wrote}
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
		if reply.Code != 200 || (!strings.Contains(path, "?name=") && !strings.Contains(reply.Body.String(), "building now")) {
			t.Fatalf("%s: %d %s", path, reply.Code, reply.Body)
		}
		if strings.Contains(path, "?name=") {
			var summaries []buildView
			if err := json.Unmarshal(reply.Body.Bytes(), &summaries); err != nil || len(summaries) != 1 || summaries[0].Output != "" {
				t.Fatalf("history list included logs: %s %v", reply.Body, err)
			}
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
	if !ok || restored.State != "failed" || restored.FailedStage != "building" || !strings.Contains(restored.Error, "restarted") || !strings.Contains(restored.Output, "building now") {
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
	info, err := os.Stat(b.path(v.Image))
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
	once   sync.Once
}

func (w *signalBuildLog) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	w.once.Do(func() { close(w.wrote) })
	return n, err
}

func TestBuildsCLILeavesActiveUploadsAloneAndOmitsLogs(t *testing.T) {
	s := store{dir: t.TempDir()}
	daemon := newBuilds()
	if err := daemon.initialize(s); err != nil {
		t.Fatal(err)
	}
	upload := filepath.Join(s.dir, "p0s-context-active")
	if err := os.WriteFile(upload, []byte("upload"), 0600); err != nil {
		t.Fatal(err)
	}
	at := time.Unix(100, 0).UTC()
	failed := buildView{
		Name: "web", Image: builtImageFor("web", at), At: at, State: "failed",
		FailedStage: "deploying", Output: "private output", Error: "private error",
	}
	next := at.Add(time.Minute)
	active := buildView{Name: "web", Image: builtImageFor("web", next), At: next, State: "building"}
	other := buildView{Name: "web-api", Image: builtImageFor("web-api", next), At: next, State: "failed"}
	for _, v := range []*buildView{&failed, &active, &other} {
		if err := daemon.add(v); err != nil {
			t.Fatal(err)
		}
	}

	var out strings.Builder
	if err := s.buildsCLI([]string{"--app", "web", "--state", "failed", "--limit", "1", "--json"}, &out); err != nil {
		t.Fatal(err)
	}
	var rows []buildView
	if err := json.Unmarshal([]byte(out.String()), &rows); err != nil || len(rows) != 1 ||
		rows[0].Image != failed.Image || rows[0].FailedStage != "deploying" || strings.Contains(out.String(), "private") {
		t.Fatalf("unexpected build summary: %s (%v)", out.String(), err)
	}
	if _, err := os.Stat(upload); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(daemon.path(active.Image))
	var saved buildView
	if err != nil || json.Unmarshal(data, &saved) != nil || saved.State != "building" {
		t.Fatalf("listing interfered with an active build: %s (%v)", data, err)
	}
}

func TestBuildAdmissionAndDamagedHistory(t *testing.T) {
	s, token := tokenService(t)
	s.builds = newBuilds()
	history := filepath.Join(s.store.dir, "builds")
	if err := os.Mkdir(history, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(history, "broken.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	abandoned := filepath.Join(s.store.dir, "p0s-context-interrupted")
	if err := os.WriteFile(abandoned, []byte("upload"), 0600); err != nil {
		t.Fatal(err)
	}
	handler := s.handler()
	if _, err := os.Stat(abandoned); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned upload not cleaned: %v", err)
	}
	for _, path := range []string{"/healthz", "/api/auth/methods"} {
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, httptest.NewRequest("GET", "http://127.0.0.1"+path, nil))
		if reply.Code != 200 {
			t.Fatalf("history disabled %s: %d %s", path, reply.Code, reply.Body)
		}
	}
	reservations := []*uploadReservation{}
	for i := range pendingBuilds {
		reservation, err := s.builds.reserveUpload(fmt.Sprintf("queued-%d", i), 1)
		if err != nil {
			t.Fatal(err)
		}
		reservations = append(reservations, reservation)
	}
	body := &trackedBuildBody{}
	request := httptest.NewRequest("POST", "http://127.0.0.1"+buildPath+"?name=extra", body)
	request.Header.Set("Authorization", "Bearer "+token)
	reply := httptest.NewRecorder()
	handler.ServeHTTP(reply, request)
	if reply.Code != 409 || body.read {
		t.Fatalf("full queue read rejected body: %d read=%v", reply.Code, body.read)
	}
	s.builds.releaseUpload("queued-0", reservations[0])
	if _, err := s.builds.reserveUpload("queued-0", 1); err != nil {
		t.Fatal(err)
	}
	s.builds.releaseUpload("queued-0", reservations[0])
	if _, err := s.builds.reserveUpload("queued-0", 1); !errors.Is(err, errBuildBusy) {
		t.Fatalf("stale release removed newer reservation: %v", err)
	}
	// An active upload reserves the name before its body starts streaming.
	body = &trackedBuildBody{}
	request = httptest.NewRequest("POST", "http://127.0.0.1"+buildPath+"?name=queued-1", body)
	request.Header.Set("Authorization", "Bearer "+token)
	reply = httptest.NewRecorder()
	handler.ServeHTTP(reply, request)
	if reply.Code != 409 || body.read {
		t.Fatalf("duplicate read rejected body: %d read=%v", reply.Code, body.read)
	}

	for name, reservation := range s.builds.uploads {
		s.builds.releaseUpload(name, reservation)
	}
	body = &trackedBuildBody{}
	request = httptest.NewRequest("POST", "http://127.0.0.1"+buildPath+"?name=oversized", body)
	request.ContentLength = maxBuildContext + 1
	request.Header.Set("Authorization", "Bearer "+token)
	reply = httptest.NewRecorder()
	handler.ServeHTTP(reply, request)
	if reply.Code != 413 || body.read {
		t.Fatalf("oversized request read body: %d read=%v", reply.Code, body.read)
	}
}

type trackedBuildBody struct{ read bool }

func (b *trackedBuildBody) Read([]byte) (int, error) { b.read = true; return 0, io.EOF }

func TestBuildPersistenceFailureAndCommittedRecovery(t *testing.T) {
	st := store{dir: t.TempDir()}
	b := newBuilds()
	if err := b.initialize(st); err != nil {
		t.Fatal(err)
	}
	v := &buildView{Image: "p0s-build/web:1", Name: "web", State: "deploying", At: time.Now().UTC()}
	if err := b.add(v); err != nil {
		t.Fatal(err)
	}
	if err := st.access(func(state *state) error {
		state.Apps["web"] = app{Subdomain: "web", Current: revision{Image: v.Image}}
		return st.save(state)
	}); err != nil {
		t.Fatal(err)
	}
	recovered := newBuilds()
	if err := recovered.initialize(st); err != nil {
		t.Fatal(err)
	}
	ready, _ := recovered.find(v.Image)
	if ready.State != "ready" {
		t.Fatalf("committed deployment not recovered: %+v", ready)
	}
	// A filesystem failure must cancel the subprocess with its actual cause and release the app.
	if err := os.Remove(b.path(v.Image)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(st.dir, "builds")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(st.dir, "builds"), []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	writer := buildLogWriter{b, v, cancel}
	if _, err := writer.Write([]byte("next build step")); err == nil || context.Cause(ctx) == nil || !strings.Contains(context.Cause(ctx).Error(), "save build history") {
		t.Fatalf("storage failure lost: %v / %v", err, context.Cause(ctx))
	}
	if err := b.update(v, func(v *buildView) { v.State, v.Error = "failed", context.Cause(ctx).Error() }); err == nil {
		t.Fatal("expected persistence failure")
	}
	failed, _ := b.find(v.Image)
	if failed.State != "failed" {
		t.Fatalf("persistence failure left app blocked: %+v", failed)
	}
	if err := os.Remove(filepath.Join(st.dir, "builds")); err != nil {
		t.Fatal(err)
	}
	if err := b.add(&buildView{Image: "p0s-build/web:2", Name: "web", State: "queued"}); err != nil {
		t.Fatalf("failed build blocked retry: %v", err)
	}
}

func TestRecoveryOnlyRemovesOwnedOrphans(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}, builds: newBuilds()}
	live, orphan, foreign, unknown, newer, missing := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64), strings.Repeat("d", 64), strings.Repeat("e", 64), strings.Repeat("f", 64)
	owner := deploymentOwner(s.store.dir)
	now := time.Now().UTC()
	st := state{Apps: map[string]app{"web": {ID: live, Current: revision{Image: "p0s-build/web:2", At: now}, Previous: &revision{Image: "p0s-build/web:1"}}}}
	var removed []string
	calls := 0
	s.docker.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		calls++
		switch args[0] {
		case "ps":
			return []byte(strings.Join([]string{live, missing, orphan, foreign, unknown, newer}, "\n")), nil
		case "container":
			id := args[len(args)-1]
			if id == missing {
				return nil, errors.New("container disappeared")
			}
			owned, name, at := owner, "web", now.Add(-time.Minute)
			if id == foreign {
				owned = "another-server"
			}
			if id == unknown {
				name = "restored-backup-missing-app"
			}
			if id == newer {
				at = now.Add(time.Minute)
			}
			return fmt.Appendf(nil, `[{"Id":%q,"Config":{"Labels":{"dev.p0code.deploy.owner":%q,"dev.p0code.deploy.app":%q,"dev.p0code.deploy.at":%q}}}]`, id, owned, name, at.Format(time.RFC3339Nano)), nil
		case "rm":
			if slices.Contains(args, "--volumes") {
				t.Error("recovery discarded anonymous volumes")
			}
			removed = append(removed, args[len(args)-1])
			return nil, nil
		case "image":
			if args[1] == "ls" {
				return []byte("p0s-build/web:1\np0s-build/web:2\np0s-build/web:orphan\np0s-build/restored-backup-missing-app:1\n"), nil
			}
			removed = append(removed, args[len(args)-1])
			return nil, nil
		}
		return nil, fmt.Errorf("unexpected command %v", args)
	}
	if err := s.recoverDeployments(context.Background(), &st); !errors.Is(err, os.ErrNotExist) || calls != 0 {
		t.Fatalf("missing state triggered cleanup: %v / %d calls", err, calls)
	}
	if err := s.store.save(&state{Apps: map[string]app{}}); err != nil {
		t.Fatal(err)
	}
	if err := s.recoverDeployments(context.Background(), &state{}); err != nil || calls != 0 {
		t.Fatalf("empty state triggered cleanup: %v / %d calls", err, calls)
	}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	if err := s.recoverDeployments(context.Background(), &st); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(removed, []string{orphan, "p0s-build/web:orphan"}) {
		t.Fatalf("unsafe cleanup: %v", removed)
	}
}

func TestVerifyHTTPS(t *testing.T) {
	for _, code := range []int{200, 302, 401, 502, 503} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			client := &http.Client{Transport: testTransport(func(r *http.Request) (*http.Response, error) {
				if code >= 500 {
					defer cancel()
				}
				return &http.Response{StatusCode: code, Body: http.NoBody, Header: make(http.Header)}, nil
			})}
			if verifyHTTPS(ctx, client, "https://web.example.test") != (code < 500) {
				t.Fatal("incorrect readiness")
			}
		})
	}
	if !awaitHTTPS("http://local.example.test") {
		t.Fatal("plain HTTP should not need TLS")
	}
}
