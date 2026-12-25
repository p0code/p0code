package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"
)

func testUpdater(t *testing.T) *serverUpdater {
	t.Helper()
	base := t.TempDir()
	u := &serverUpdater{dataDir: filepath.Join(base, "state"), statusDir: filepath.Join(base, "updater"), unitDir: filepath.Join(base, "units"), installer: filepath.Join(base, "install.sh"), version: "0.2.7-nightly.20261213.43", watching: func() bool { return true }}
	for _, dir := range []string{u.dataDir, u.statusDir, u.unitDir} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{u.installer, filepath.Join(u.unitDir, "p0server-update.path"), filepath.Join(u.unitDir, "p0server-update.service")} {
		if err := os.WriteFile(path, nil, 0644); err != nil {
			t.Fatal(err)
		}
	}
	return u
}

func TestServerUpdateAPI(t *testing.T) {
	u := testUpdater(t)
	s := service{store: store{dir: u.dataDir}, updater: u}
	var token, session string
	if err := s.store.access(func(st *state) error {
		st.Config = config{BaseDomain: "example.com", TLS: true, Admin: "deploy"}
		_, token = issue(st, "deploy", false)
		_, session = issue(st, "panel", true)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	call := func(method, path, body, bearer string, cookie bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "https://deploy.example.com"+path, strings.NewReader(body))
		if cookie {
			r.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		} else if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	want := func(w *httptest.ResponseRecorder, code int) {
		t.Helper()
		if w.Code != code {
			t.Fatalf("got %d, want %d: %s", w.Code, code, w.Body)
		}
		if code >= 400 {
			var body struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error == "" {
				t.Fatalf("error contract: %s", w.Body)
			}
		}
	}
	for _, route := range []struct{ method, path string }{{"GET", "/api/deploy/server"}, {"POST", "/api/deploy/server/update"}} {
		want(call(route.method, route.path, `{}`, "", false), 401)
		want(call(route.method, route.path, `{}`, "", true), 401)
		want(call(route.method, route.path, `{}`, session, false), 401)
	}
	get := call("GET", "/api/deploy/server", "", token, false)
	want(get, 200)
	var view struct {
		Version   string        `json:"version"`
		CanUpdate bool          `json:"canUpdate"`
		Update    *serverUpdate `json:"update"`
	}
	if err := json.Unmarshal(get.Body.Bytes(), &view); err != nil || view.Version != u.version || !view.CanUpdate || view.Update != nil {
		t.Fatalf("initial server: %s", get.Body)
	}
	for _, body := range []string{`{}`, `{"version":"v0.2.8"}`, `{"version":"0.2.8","command":"no"}`, `{"version":"0.2.8"} {}`, `{"version":"../release"}`} {
		want(call("POST", "/api/deploy/server/update", body, token, false), 400)
	}
	want(call("POST", "/api/deploy/server/update", `{"version":"0.2.7-nightly.20261213.42"}`, token, false), 409)
	want(call("POST", "/api/deploy/server/update", fmt.Sprintf(`{"version":%q}`, u.version), token, false), 200)
	if err := os.Remove(filepath.Join(u.unitDir, "p0server-update.path")); err != nil {
		t.Fatal(err)
	}
	want(call("POST", "/api/deploy/server/update", `{"version":"0.2.8"}`, token, false), 501)
	get = call("GET", "/api/deploy/server", "", token, false)
	if err := json.Unmarshal(get.Body.Bytes(), &view); err != nil || view.CanUpdate || view.Update != nil {
		t.Fatalf("old install: %s", get.Body)
	}
	if err := os.WriteFile(filepath.Join(u.unitDir, "p0server-update.path"), nil, 0644); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	codes := make(chan int, 8)
	for range 8 {
		wg.Go(func() { codes <- call("POST", "/api/deploy/server/update", `{"version":"0.2.8"}`, token, false).Code })
	}
	wg.Wait()
	close(codes)
	accepted := 0
	for code := range codes {
		if code == 202 {
			accepted++
		} else if code != 409 {
			t.Fatalf("concurrent update: %d", code)
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d requests", accepted)
	}
	want(call("POST", "/api/deploy/server/update", fmt.Sprintf(`{"version":%q}`, u.version), token, false), 409)
	if err := u.apply(func(target string, output io.Writer) error {
		if target != "0.2.8" {
			t.Fatalf("installer target: %s", target)
		}
		get := call("GET", "/api/deploy/server", "", token, false)
		if err := json.Unmarshal(get.Body.Bytes(), &view); err != nil || view.Update.State != "running" {
			t.Fatalf("running state: %s", get.Body)
		}
		want(call("POST", "/api/deploy/server/update", `{"version":"0.2.9"}`, token, false), 409)
		_, _ = io.WriteString(output, "installer: previous binary restored\n")
		return errors.New("readiness failed")
	}); err != nil {
		t.Fatal(err)
	}
	// A fresh handler must see the last result even though the daemon restarted.
	h = s.handler()
	get = call("GET", "/api/deploy/server", "", token, false)
	if err := json.Unmarshal(get.Body.Bytes(), &view); err != nil || view.Update.State != "failed" || view.Update.Error == "" || !strings.Contains(view.Update.Output, "previous binary restored") || view.Update.At.IsZero() {
		t.Fatalf("persisted failure: %s", get.Body)
	}
	want(call("POST", "/api/deploy/server/update", `{"version":"0.2.8"}`, token, false), 202)
	if err := u.apply(func(string, io.Writer) error { return nil }); err != nil {
		t.Fatal(err)
	}
	status, err := u.status()
	if err != nil || status.State != "done" || status.Target != "0.2.8" {
		t.Fatalf("done: %+v %v", status, err)
	}
	if _, err := os.Stat(filepath.Join(u.dataDir, updateRequestName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("request not cleared: %v", err)
	}
}

func TestRootUpdaterRejectsUntrustedRequests(t *testing.T) {
	for _, kind := range []string{"invalid version", "extra fields", "symlink", "downgrade", "FIFO", "directory", "oversized"} {
		t.Run(kind, func(t *testing.T) {
			u := testUpdater(t)
			request := filepath.Join(u.dataDir, updateRequestName)
			data := `{"version":"v0.2.8"}`
			switch kind {
			case "extra fields":
				data = `{"version":"0.2.8","installer":"other"}`
			case "downgrade":
				data = `{"version":"0.2.6"}`
			case "FIFO":
				if err := syscall.Mkfifo(request, 0600); err != nil {
					t.Fatal(err)
				}
			case "directory":
				if err := os.Mkdir(request, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(request, "invalid"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			case "oversized":
				data = strings.Repeat("x", (128<<10)+1)
			case "symlink":
				path := filepath.Join(u.dataDir, "other.json")
				if err := os.WriteFile(path, []byte(`{"version":"0.2.8"}`), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(path, request); err != nil {
					t.Fatal(err)
				}
			}
			if kind != "symlink" && kind != "FIFO" && kind != "directory" {
				if err := os.WriteFile(request, []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := u.apply(func(string, io.Writer) error { t.Fatal("invalid request reached installer"); return nil }); err != nil {
				t.Fatal(err)
			}
			status, err := u.status()
			if err != nil || status.State != "failed" || status.Error == "" {
				t.Fatalf("rejected status: %+v %v", status, err)
			}
			if _, err := os.Lstat(request); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("request not cleared: %v", err)
			}
		})
	}
}

func TestUpdateReleaseOrdering(t *testing.T) {
	for _, pair := range [][2]string{{"0.2.7-nightly.20261213.9", "0.2.7-nightly.20261213.43"}, {"0.2.7-nightly.20261213.43", "0.2.7"}, {"0.2.7", "0.2.8-nightly.1"}, {"0.9.0", "0.10.0"}, {"0.2.7-main.9", "0.2.7-nightly.1"}, {"0.2.7-alpha.1", "0.2.7-alpha.beta"}} {
		if compareRelease(pair[0], pair[1]) >= 0 || compareRelease(pair[1], pair[0]) <= 0 || compareRelease(pair[0], pair[0]) != 0 {
			t.Fatalf("ordering: %v", pair)
		}
	}
}

func TestUpdaterRecoveryAndAvailability(t *testing.T) {
	u := testUpdater(t)
	if !u.available() {
		t.Fatal("configured updater is unavailable")
	}
	u.watching = func() bool { return false }
	if u.available() {
		t.Fatal("disabled watcher advertised updates")
	}
	u.watching = func() bool { return true }
	if err := os.Remove(u.statusDir); err != nil {
		t.Fatal(err)
	}
	if u.available() {
		t.Fatal("missing status dir advertised updates")
	}
	if err := os.Mkdir(u.statusDir, 0700); err != nil {
		t.Fatal(err)
	}
	unit := filepath.Join(u.unitDir, "p0server-update.path")
	if err := os.Remove(unit); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(u.installer, unit); err != nil {
		t.Fatal(err)
	}
	if u.available() {
		t.Fatal("symlinked unit advertised updates")
	}
	if newServerUpdater(t.TempDir()).available() {
		t.Fatal("custom data directory advertised updates")
	}

	statusFile := filepath.Join(u.statusDir, "status.json")
	if err := os.WriteFile(statusFile, []byte(`{"state":"done","target":"0.2.8","at":"2026-12-13T12:00:00Z","futureField":true}`), 0640); err != nil {
		t.Fatal(err)
	}
	status, err := u.status()
	if err != nil || status.State != "done" {
		t.Fatalf("future status fields: %+v %v", status, err)
	}
	if err := u.finish("exit-code"); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || status.State != "failed" || status.Error == "" {
		t.Fatalf("failed updater retained an earlier success: %+v %v", status, err)
	}
	if err := os.WriteFile(statusFile, []byte(`broken`), 0640); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || status.State != "failed" || status.Error == "" {
		t.Fatalf("corrupt status recovery: %+v %v", status, err)
	}
	if err := u.saveStatus(serverUpdate{State: "running", Target: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || status.State != "failed" {
		t.Fatalf("orphaned running status: %+v %v", status, err)
	}
	if err := u.enqueue(updateRequest{Version: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	if err := u.finish("timeout"); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || status.State != "failed" || !strings.Contains(status.Error, "timeout") {
		t.Fatalf("timeout cleanup: %+v %v", status, err)
	}
	if _, err := os.Stat(filepath.Join(u.dataDir, updateRequestName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("timeout kept request: %v", err)
	}

	if err := u.enqueue(updateRequest{Version: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(statusFile); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(u.statusDir); err != nil {
		t.Fatal(err)
	}
	if err := u.apply(func(string, io.Writer) error { t.Fatal("installer ran without durable status"); return nil }); err == nil {
		t.Fatal("expected status persistence failure")
	}
	if _, err := os.Stat(filepath.Join(u.dataDir, updateRequestName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("persistence failure kept request: %v", err)
	}
}

func TestUpdaterOutputAndTerminalTransition(t *testing.T) {
	u := testUpdater(t)
	if err := u.enqueue(updateRequest{Version: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	if err := u.apply(func(string, io.Writer) error { return nil }); err != nil {
		t.Fatal(err)
	}
	status, err := u.status()
	if err != nil || status.State != "done" {
		t.Fatalf("done: %+v %v", status, err)
	}
	// Publishing the terminal status precedes removing the request.
	if err := u.enqueue(updateRequest{Version: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	if err := u.saveStatus(serverUpdate{State: "done", Target: "0.2.8", At: time.Now()}); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || status.State != "done" {
		t.Fatalf("terminal status regressed to pending: %+v %v", status, err)
	}
	if err := u.clearRequest(); err != nil {
		t.Fatal(err)
	}
	if err := u.enqueue(updateRequest{Version: "0.2.8"}); err != nil {
		t.Fatal(err)
	}
	if err := u.apply(func(_ string, output io.Writer) error {
		_, err := output.Write(append([]byte(strings.Repeat("x", 20<<10)), []byte("\xff尾\x00")...))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	status, err = u.status()
	if err != nil || len(status.Output) != 16<<10 || !utf8.ValidString(status.Output) || !strings.HasSuffix(status.Output, "?尾\x00") {
		t.Fatalf("bounded UTF-8 output: length %d, error %v", len(status.Output), err)
	}
}

func TestUpdateBuildGuard(t *testing.T) {
	b := newBuilds()
	b.uploads["demo"] = &uploadReservation{}
	if !b.hasWork() {
		t.Fatal("missed upload")
	}
	delete(b.uploads, "demo")
	b.all = []*buildView{{State: "ready"}, {State: "failed"}, {State: "queued"}}
	if !b.hasWork() {
		t.Fatal("missed queued build")
	}
	b.all[2].State = "ready"
	if b.hasWork() {
		t.Fatal("completed builds blocked update")
	}
}

func TestPortalUpdates(t *testing.T) {
	u := testUpdater(t)
	s := service{store: store{dir: u.dataDir}, updater: u}
	var session, token string
	if err := s.store.access(func(st *state) error {
		st.Config = config{BaseDomain: "example.com", TLS: true, Admin: "deploy"}
		_, session = issue(st, "panel", true)
		_, token = issue(st, "deploy", false)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	const origin = "https://deploy.example.com"
	for _, tc := range []struct {
		path, from string
		browser    bool
		want       int
	}{
		{"", "", false, 401}, {"", "", true, 200}, {"/check", origin, false, 401}, {"/check", "", true, 403}, {"/update", origin, false, 401}, {"/update", "https://other.example.com", true, 403}, {"/update", origin, true, 202}, {"/update", origin, true, 409},
	} {
		method := "POST"
		if tc.path == "" {
			method = "GET"
		}
		r := httptest.NewRequest(method, origin+"/api/portal/server"+tc.path, strings.NewReader(`{"version":"0.2.8"}`))
		if tc.browser {
			r.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		} else {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		r.Header.Set("Origin", tc.from)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%+v: %d %s", tc, w.Code, w.Body)
		}
	}
}

func TestReleaseTarget(t *testing.T) {
	const assets = `"assets":[{"name":"p0s-linux-arm64.tar.gz"},{"name":"p0s-linux-arm64.tar.gz.sha256"}]`
	stable := `{"tag_name":"v1.2.3",` + assets + `}`
	nightly := `[{"tag_name":"v2.0.0-nightly.10","prerelease":true,` + assets + `},{"tag_name":"v2.0.0-nightly.9","prerelease":true,` + assets + `},{"tag_name":"v2.0.0-nightly.11","prerelease":true,"assets":[{"name":"p0s-linux-arm64.tar.gz"}]},{"tag_name":"v3.0.0",` + assets + `}]`
	for _, tc := range []struct {
		data, arch string
		nightly    bool
		want       string
	}{
		{stable, "arm64", false, "1.2.3"}, {stable, "amd64", false, ""}, {nightly, "arm64", true, "2.0.0-nightly.10"}, {`{"tag_name":"v1.2.3","draft":true,` + assets + `}`, "arm64", false, ""}, {"broken", "arm64", false, ""},
	} {
		v, err := releaseTarget(strings.NewReader(tc.data), tc.nightly, tc.arch)
		if v != tc.want || (err == nil) != (tc.want != "") {
			t.Fatalf("%s: %q %v", tc.data, v, err)
		}
	}
}
