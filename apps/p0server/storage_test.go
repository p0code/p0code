package main

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func (s service) testStorage(t *testing.T, name string, paths ...string) {
	t.Helper()
	if err := s.store.access(func(st *state) error { return s.setStorage(context.Background(), st, name, paths) }); err != nil {
		t.Fatal(err)
	}
}

func (s service) testApp(t *testing.T, name string) app {
	t.Helper()
	st, err := s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	return st.Apps[name]
}

func (s service) testMarkers(t *testing.T) []string {
	t.Helper()
	markers, err := filepath.Glob(filepath.Join(s.store.dir, "candidate-*"))
	if err != nil {
		t.Fatal(err)
	}
	return markers
}

func TestStorageCLILimitsOutputToSelectedAppMounts(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	st := state{Apps: map[string]app{
		"shop": {
			Storage: []string{"/data", "/uploads"},
			Current: revision{Env: map[string]string{"TOKEN": "private"}},
		},
		"worker": {Storage: []string{"/data"}},
	}}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := s.storageCLI([]string{"--app", "shop", "--json"}, &out); err != nil {
		t.Fatal(err)
	}
	var rows []map[string]string
	if err := json.Unmarshal([]byte(out.String()), &rows); err != nil {
		t.Fatal(err)
	}
	paths := st.Apps["shop"].Storage
	if len(rows) != len(paths) {
		t.Fatalf("unexpected mounts: %s", out.String())
	}
	for i, path := range paths {
		want := map[string]string{"app": "shop", "path": path, "volume": volumeName(s.store.dir, "shop", path)}
		if !maps.Equal(rows[i], want) {
			t.Fatalf("expected only %v, got %v", want, rows[i])
		}
	}
}

func TestStorageValidation(t *testing.T) {
	for _, paths := range [][]string{nil, {}, {"/data"}, {"/var/lib/postgresql/data", "/var/lib/post"}, {"/a_b-c.d/E1"}, {"/device"}} {
		if err := validStorage(paths); err != nil {
			t.Errorf("%q: %v", paths, err)
		}
	}
	many := []string{}
	for _, letter := range "abcdefghijk" {
		many = append(many, "/"+string(letter))
	}
	for _, paths := range [][]string{
		{""}, {"/"}, {"data"}, {"/data/"}, {"//data"}, {"/a/../b"}, {"/.."}, {"/a/./b"}, {"/a,readonly"}, {"/a b"}, {`/a"b`}, {"/a\n"}, {"/ä"},
		{"/" + strings.Repeat("a", 255)}, {"/proc"}, {"/sys/fs"}, {"/dev/shm"}, {"/a", "/a"}, {"/a", "/a/b"}, {"/a/b", "/a"}, many,
	} {
		if validStorage(paths) == nil {
			t.Errorf("accepted %q", paths)
		}
	}
	input := deployInput{Name: "web", Source: source{Kind: "image", Image: "nginx"}, Storage: []string{"/proc"}}
	if input.validate() == nil {
		t.Error("deploy accepted a system path")
	}
}

func TestStorageSurvivesReplacements(t *testing.T) {
	s, f := reliabilityService(t)
	if err := s.testAction("one", "redeploy"); err != nil {
		t.Fatal(err)
	}
	start := slices.Index(f.calls, "start "+s.testApp(t, "one").ID)
	stop := slices.IndexFunc(f.calls, func(call string) bool { return strings.HasPrefix(call, "stop ") })
	if start < 0 || stop <= start {
		t.Fatalf("replacement should start before the old container stops: %v", f.calls)
	}
	previous := s.testApp(t, "one").Previous
	s.testStorage(t, "one", "/data", "/srv/files")
	a := s.testApp(t, "one")
	if a.Previous == nil || !a.Previous.At.Equal(previous.At) || a.History[len(a.History)-1].Action != "storage" {
		t.Fatalf("storage change replaced the rollback target: %+v", a)
	}
	mounts := f.containers[a.ID].mounts
	volume := volumeName(s.store.dir, "one", "/data")
	want := "type=volume,source=" + volume + ",target=/data,volume-label=dev.p0code.deploy.owner=" + deploymentOwner(s.store.dir) + ",volume-label=dev.p0code.deploy.app=one"
	if len(mounts) != 2 || mounts[0] != want || !strings.HasPrefix(volume, "p0code-one-") {
		t.Fatalf("mounts: %q", mounts)
	}
	if volume == volumeName(s.store.dir, "two", "/data") || volume == volumeName(s.store.dir, "one", "/srv/files") || volume == volumeName(t.TempDir(), "one", "/data") {
		t.Fatal("volume is not unique to the server, app and path")
	}
	steps := map[string]func(*state) error{
		"redeploy": func(st *state) error { return s.action(context.Background(), st, "one", "redeploy") },
		"rollback": func(st *state) error { return s.action(context.Background(), st, "one", "rollback") },
		"env": func(st *state) error {
			return s.setEnv(context.Background(), st, "one", map[string]string{"A": "b"})
		},
		"deploy": func(st *state) error {
			return s.deploy(context.Background(), st, deployInput{Name: "one", Source: source{Kind: "image", Image: "nginx:2"}})
		},
	}
	for name, step := range steps {
		old := s.testApp(t, "one").ID
		f.calls = nil
		if err := s.store.access(step); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		a := s.testApp(t, "one")
		if a.ID == old || !slices.Equal(f.containers[a.ID].mounts, mounts) || !slices.Equal(a.Storage, []string{"/data", "/srv/files"}) {
			t.Fatalf("%s lost storage: %+v %q", name, a, f.containers[a.ID].mounts)
		}
		stop, start := slices.Index(f.calls, "stop "+old), slices.Index(f.calls, "start "+a.ID)
		if stop < 0 || start < stop {
			t.Fatalf("%s: old container not stopped first: %v", name, f.calls)
		}
	}
	if len(s.testMarkers(t)) != 0 {
		t.Fatal("markers left behind")
	}
	s.testStorage(t, "one")
	if a := s.testApp(t, "one"); len(a.Storage) != 0 || len(f.containers[a.ID].mounts) != 0 {
		t.Fatalf("storage not detached: %+v", a)
	}
}

func TestStorageFailureRestoresOldContainer(t *testing.T) {
	for _, mode := range []string{"readiness", "commit", "conflict", "user-stopped", "candidate-stuck"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			s, f := reliabilityService(t)
			s.testStorage(t, "one", "/data")
			old := s.testApp(t, "one").ID
			if mode == "user-stopped" {
				if err := s.testAction("one", "stop"); err != nil {
					t.Fatal(err)
				}
			}
			var candidate string
			stuck := mode == "candidate-stuck"
			f.fail = func(args []string) error {
				id := args[len(args)-1]
				if args[0] == "start" && id != old && candidate == "" {
					candidate = id
					writer := s.store
					if err := writer.access(func(st *state) error {
						// Saved by someone else during the deployment; the repair must not undo it.
						issue(st, "new login", false)
						if mode == "conflict" {
							st.Config.Admin = "panel"
						}
						return s.store.save(st)
					}); err != nil {
						t.Error(err)
					}
				}
				if id == candidate && (args[0] == "container" && mode != "commit" && mode != "conflict" || args[0] == "rm" && stuck) {
					return errors.New("failed")
				}
				return nil
			}
			if mode == "commit" {
				caddy := s.run
				s.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
					if candidate != "" && args[0] == "validate" {
						if f.containers[candidate] != nil {
							return nil, errors.New("refused")
						}
					}
					return caddy(ctx, bin, args...)
				}
			}
			f.calls = nil
			err := s.testAction("one", "redeploy")
			if err == nil || candidate == "" {
				t.Fatalf("deployment succeeded: %v", err)
			}
			st, _ := s.store.read()
			if st.Apps["one"].ID != old || len(st.Tokens) != 1 {
				t.Fatalf("repair overwrote saved state: %+v", st)
			}
			routes, _ := os.ReadFile(filepath.Join(s.store.dir, "routes"))
			routed := strings.Contains(string(routes), "header_up Cookie") && strings.Count(string(routes), "App unavailable") == 0
			if stuck {
				if f.containers[old].status != "exited" || !strings.Contains(err.Error(), "could not be removed") || routed {
					t.Fatalf("old container used storage of a stuck candidate: %v", err)
				}
				if err := s.testAction("one", "start"); err == nil || f.containers[old].status != "exited" {
					t.Fatalf("start ignored the stuck candidate: %v", err)
				}
				stuck = false
				if err := s.testAction("one", "start"); err != nil || f.containers[old].status != "running" || f.containers[candidate] != nil {
					t.Fatalf("could not recover: %v", err)
				}
				if len(s.testMarkers(t)) != 0 {
					t.Fatal("marker left behind")
				}
				return
			}
			if f.containers[candidate] != nil || len(s.testMarkers(t)) != 0 {
				t.Fatal("candidate left behind")
			}
			if mode == "user-stopped" {
				if f.containers[old].status != "exited" || slices.Contains(f.calls, "start "+old) {
					t.Fatal("started an app its user had stopped")
				}
				return
			}
			remove, start := slices.Index(f.calls, "rm "+candidate), slices.Index(f.calls, "start "+old)
			if remove < 0 || start < remove || f.containers[old].status != "running" || !routed {
				t.Fatalf("old app not restored: %v\n%s", f.calls, routes)
			}
		})
	}
}

func TestStorageCrashRecovery(t *testing.T) {
	for _, mode := range []string{"running", "candidate-gone", "committed", "user-stopped", "old-format", "candidate-stuck"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			s, f := reliabilityService(t)
			s.testStorage(t, "one", "/data")
			old := s.testApp(t, "one").ID
			if mode == "user-stopped" {
				if err := s.testAction("one", "stop"); err != nil {
					t.Fatal(err)
				}
			}
			// Keep what a crash would leave: the marker as written, and both containers as they were.
			var candidate string
			var marker []byte
			f.fail = func(args []string) error {
				if id := args[len(args)-1]; args[0] == "start" && id != old && candidate == "" {
					candidate = id
					marker, _ = os.ReadFile(filepath.Join(s.store.dir, "candidate-"+id))
					return errors.New("crash")
				}
				return nil
			}
			if err := s.testAction("one", "redeploy"); err == nil {
				t.Fatal("deployment succeeded")
			}
			f.fail = nil
			mounts := f.containers[old].mounts
			f.containers[old].status = "exited"
			f.containers[candidate] = &fakeContainer{app: "one", status: "running", port: 80, host: 20001, mounts: mounts}
			switch mode {
			case "candidate-gone":
				delete(f.containers, candidate)
			case "old-format":
				marker = []byte("one\n" + old)
			case "candidate-stuck":
				f.fail = func(args []string) error {
					if args[0] == "rm" {
						return errors.New("busy")
					}
					return nil
				}
			}
			if err := os.WriteFile(filepath.Join(s.store.dir, "candidate-"+candidate), marker, 0600); err != nil {
				t.Fatal(err)
			}
			// The fake reports only the app label; recovery also checks the owner.
			docker := s.docker.run
			s.docker.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				out, err := docker(ctx, bin, args...)
				owner := `"Labels":{"dev.p0code.deploy.owner":"` + deploymentOwner(s.store.dir) + `",`
				if args[0] == "image" {
					out = nil
				}
				return []byte(strings.Replace(string(out), `"Labels":{`, owner, 1)), err
			}
			if err := s.store.access(func(st *state) error {
				if mode == "committed" {
					a := st.Apps["one"]
					a.ID = candidate
					st.Apps["one"] = a
					if err := s.store.save(st); err != nil {
						return err
					}
				}
				if err := s.apply(context.Background(), st); err != nil {
					return err
				}
				return s.recoverDeployments(context.Background(), st)
			}); err != nil {
				t.Fatal(err)
			}
			wantRunning := mode == "running" || mode == "candidate-gone"
			if c := f.containers[old]; (c.status == "running") != wantRunning {
				t.Fatalf("old container is %s", c.status)
			}
			routes, _ := os.ReadFile(filepath.Join(s.store.dir, "routes"))
			if strings.Contains(string(routes), "App unavailable") != (!wantRunning && mode != "committed") {
				t.Fatalf("routes:\n%s", routes)
			}
			kept := mode == "committed" || mode == "candidate-stuck"
			if (f.containers[candidate] != nil) != kept || len(s.testMarkers(t)) != 0 != (mode == "candidate-stuck") {
				t.Fatalf("candidate or marker: %v %v", f.containers[candidate], s.testMarkers(t))
			}
		})
	}
}

func TestPortalStorage(t *testing.T) {
	s, f := reliabilityService(t)
	var session, bearer string
	if err := s.store.access(func(st *state) error {
		st.Config.TLS, st.Config.Admin = true, "admin"
		_, session = issue(st, "browser", true)
		_, bearer = issue(st, "agent", false)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	h, admin := s.handler(), "https://admin.example.test"
	call := func(method, path, body, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, admin+path, strings.NewReader(body))
		r.Header.Set("Origin", admin)
		if token == "" {
			r.AddCookie(&http.Cookie{Name: cookieName, Value: session})
		} else {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	read := func() []storageView {
		t.Helper()
		var detail struct{ Storage []storageView }
		w := call("GET", "/api/portal/apps/one", "", "")
		if err := json.Unmarshal(w.Body.Bytes(), &detail); w.Code != 200 || err != nil || detail.Storage == nil {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return detail.Storage
	}
	if len(read()) != 0 {
		t.Fatal("unexpected storage")
	}
	const path = "/api/portal/apps/one/storage"
	for body, status := range map[string]int{`{}`: 400, `{"storage":["data"]}`: 400, `{"storage":["/data"]}`: 200} {
		if w := call("POST", path, body, ""); w.Code != status {
			t.Fatalf("%s: %d %s", body, w.Code, w.Body)
		}
	}
	if w := call("POST", path, `{"storage":[]}`, bearer); w.Code != 401 {
		t.Fatalf("agent: %d", w.Code)
	}
	if w := call("POST", "/api/portal/apps/missing/storage", `{"storage":[]}`, ""); w.Code != 404 {
		t.Fatalf("missing app: %d", w.Code)
	}
	if got := read(); len(got) != 1 || got[0] != (storageView{"/data", volumeName(s.store.dir, "one", "/data")}) || len(f.containers[s.testApp(t, "one").ID].mounts) != 1 {
		t.Fatalf("%+v", got)
	}
}

func TestMigrateExistingFolder(t *testing.T) {
	for _, failure := range []string{"saved volume", "copy", "startup", "success"} {
		t.Run(failure, func(t *testing.T) {
			s, f := reliabilityService(t)
			old := s.testApp(t, "one").ID
			var copied, removed bool
			var label string
			s.docker.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				switch args[0] {
				case "create":
					for _, arg := range args {
						if _, value, ok := strings.Cut(arg, "volume-nocopy,volume-label="+labelPrefix+"migration="); ok {
							label = value
						}
					}
				case "volume":
					if args[len(args)-1] != volumeName(s.store.dir, "one", "/data") {
						t.Fatalf("wrong volume: %v", args)
					}
					if args[1] == "rm" {
						removed = true
						return nil, nil
					}
					if failure == "saved volume" {
						return []byte("another deployment"), nil
					}
					return []byte(label), nil
				case "start":
					if failure == "startup" && args[len(args)-1] != old {
						return nil, errors.New("startup failed")
					}
				}
				return f.run(ctx, bin, args...)
			}
			s.docker.copyFolder = func(ctx context.Context, source, target, folder string) error {
				if source != old || f.containers[old].status != "exited" || f.containers[target].status != "created" || folder != "/data" {
					t.Fatal("copy must run between stop and start")
				}
				copied = true
				if failure == "copy" {
					return errors.New("copy failed")
				}
				return nil
			}
			err := s.store.access(func(st *state) error { return s.addStorage(t.Context(), st, "one", "/data") })
			a := s.testApp(t, "one")
			if failure == "success" {
				if err != nil || !copied || removed || a.ID == old || !slices.Equal(a.Storage, []string{"/data"}) || f.containers[a.ID].status != "running" {
					t.Fatalf("did not commit migration: %+v %v", a, err)
				}
				return
			}
			if err == nil || a.ID != old || f.containers[old].status != "running" || len(a.Storage) != 0 || len(s.testMarkers(t)) != 0 {
				t.Fatalf("failed to restore original: %+v %v", a, err)
			}
			if failure == "saved volume" {
				if copied || removed || slices.Contains(f.calls, "stop "+old) {
					t.Fatal("existing volume must be refused before interruption or copy")
				}
			} else if !copied || !removed {
				t.Fatal("failed migration must discard only its own uncommitted copy")
			}
		})
	}
}
