package rpcclient

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"p0d/internal/authtest"
	"p0d/internal/rpc"
	"p0d/internal/server"
)

func TestPickSkipsP0dWithoutLegacyServer(t *testing.T) {
	home := authtest.New(t)
	home.AddSession(t, "s1", "tui", authtest.AllScopes, "")
	token := home.SessionToken("s1", "tui", time.Hour, "")
	start := func() *server.Server {
		srv, err := server.Start(server.Config{Home: home.Dir, Host: "127.0.0.1", Version: "test", Logger: log.New(io.Discard, "", 0)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { srv.Close() })
		return srv
	}
	statusOnly, full := start(), start()
	full.Registry().Stream("p0d.subscribeStatus", "", func(ctx context.Context, call *rpc.Call, emit func(...any) error) error {
		return emit(map[string]any{"version": "test", "legacy": map[string]any{"state": "idle"}})
	})

	got, err := Pick(t.Context(), []string{statusOnly.URL(), full.URL()}, token)
	if err != nil || got != full.URL() {
		t.Fatalf("Pick = %q, %v; want the p0d that fronts a full server", got, err)
	}
	if _, err := Pick(t.Context(), []string{statusOnly.URL()}, token); !errors.Is(err, ErrLocalHostDown) {
		t.Fatalf("a status-only p0d alone: %v", err)
	}
	if _, err := Pick(t.Context(), []string{full.URL()}, "bad"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("a rejected token must surface so the caller signs in again: %v", err)
	}
}

func TestDesktopBootstrapTokenMatchesServer(t *testing.T) {
	// From packages/shared: currentDesktopBootstrapToken("secret", 0).
	const want = "c0bf962c57658da8944979b3a9b7b8233f78e4b156eb44690e30d2106eea0813"
	if got := desktopBootstrapToken("secret", time.UnixMilli(0)); got != want {
		t.Fatalf("token %s", got)
	}
}

func TestRunningSkipsBackendsWhosePidIsDead(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	origin := "http://" + ln.Addr().String()
	// A pid that exited: the port is held by an unrelated listener.
	dead := exec.Command("true")
	if err := dead.Run(); err != nil {
		t.Skip(err)
	}
	h := &LocalHost{userData: t.TempDir()}
	write := func(name string, v any) {
		b, _ := json.Marshal(v)
		if err := os.WriteFile(filepath.Join(h.userData, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("p0d-ready.json", map[string]any{"pid": dead.Process.Pid, "url": origin})
	write("server-runtime.json", map[string]any{"pid": dead.Process.Pid, "origin": origin})
	if got := h.Running(); len(got) != 0 {
		t.Fatalf("Running = %v; a dead pid's port must not be trusted", got)
	}
	write("server-runtime.json", map[string]any{"pid": os.Getpid(), "origin": origin})
	if got := h.Running(); len(got) != 1 || got[0] != origin {
		t.Fatalf("Running = %v; want the live backend", got)
	}
}

func TestRunningListsOnlyAP0dThatProvesItsSecret(t *testing.T) {
	const secret = "synthetic-bootstrap-secret"
	h := &LocalHost{userData: t.TempDir()}
	if err := os.Mkdir(filepath.Join(h.userData, "secrets"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.secretPath(), []byte(secret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for held, want := range map[string]int{secret: 1, "another-secret": 0} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, desktopMAC(held, "t3-desktop-readiness:"+r.URL.Query().Get("challenge")))
		}))
		// The pid is live either way, as when another process has taken over a stale one.
		b, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "url": srv.URL})
		if err := os.WriteFile(filepath.Join(h.userData, "p0d-ready.json"), b, 0o600); err != nil {
			t.Fatal(err)
		}
		got := h.Running()
		srv.Close()
		if len(got) != want {
			t.Errorf("Running = %v with a server holding %q; want %d", got, held, want)
		}
	}
}
