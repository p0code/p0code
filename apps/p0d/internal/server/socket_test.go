//go:build !windows

package server

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"p0d/internal/auth"
	"p0d/internal/authtest"
)

// shortSocket is a path short enough for the socket address limit, in a folder not yet made.
func shortSocket(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "p0s")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return filepath.Join(dir, "run", "p0d.sock")
}

func socketClient(path string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", path)
		},
		DisableKeepAlives: true,
	}}
}

func TestSocketModeSignsInByFilePermission(t *testing.T) {
	path := shortSocket(t)
	h := startWith(t, false, func(_ *authtest.Home, cfg *Config) { cfg.Socket = path })

	if h.srv.Port() != 0 || h.srv.URL() != "" {
		t.Fatalf("socket mode opened a network address: port %d url %q", h.srv.Port(), h.srv.URL())
	}
	for file, mode := range map[string]os.FileMode{path: 0o600, filepath.Dir(path): 0o700} {
		info, err := os.Stat(file)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("%s: mode %v, err %v, want %v", file, info.Mode().Perm(), err, mode)
		}
	}

	dial := func() *websocket.Conn {
		ws, _, err := websocket.Dial(context.Background(), "ws://localhost/ws?orchestrationProtocol=2",
			&websocket.DialOptions{HTTPClient: socketClient(path)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ws.CloseNow() })
		return ws
	}
	dial()
	dial()
	// One session serves every connection, so connecting again signs nobody out.
	if n := h.home.LiveSessions(t, auth.DesktopSubject); n != 1 {
		t.Fatalf("live desktop sessions = %d, want 1", n)
	}

	// A credential that is presented is still checked.
	req, _ := http.NewRequest("GET", "http://localhost/ws?orchestrationProtocol=2", nil)
	req.Header.Set("Authorization", "Bearer nonsense")
	res, err := socketClient(path).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad bearer over the socket: %s", res.Status)
	}
}

func TestSocketModeRefusesSharedFolderAndLiveSocket(t *testing.T) {
	path := shortSocket(t)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if l, err := listenSocket(path); err == nil {
		l.Close()
		t.Fatal("listened in a folder others can open")
	}
	if err := os.Chmod(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if l, err := listenSocket(path); err == nil {
		l.Close()
		t.Fatal("replaced a regular file")
	}
	os.Remove(path)

	first, err := listenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := first.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	if l, err := listenSocket(path); err == nil {
		l.Close()
		t.Fatal("took over a socket that is being served")
	}
	// A crashed server leaves its file behind; the next one replaces it.
	first.(*net.UnixListener).SetUnlinkOnClose(false)
	first.Close()
	second, err := listenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	second.Close()
}

func TestAssetListenerServesOnlyAssetsWithoutASession(t *testing.T) {
	path := shortSocket(t)
	h := startWith(t, true, func(_ *authtest.Home, cfg *Config) { cfg.Socket = path })
	base, err := h.srv.assetsURL()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(base, "http://127.0.0.1:") {
		t.Fatalf("assets url = %q", base)
	}
	if again, _ := h.srv.assetsURL(); again != base {
		t.Fatalf("second listener: %q then %q", base, again)
	}
	for _, refused := range []string{"/ws", "/oauth/token", "/api/auth/session", "/api/assets/../auth/session", "/api/assets/%2e%2e/auth/session"} {
		res, err := http.Get(base + refused)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusNotFound && res.Request.URL.Path == refused {
			t.Fatalf("%s: %s", refused, res.Status)
		}
	}
	res, err := http.Post(base+"/api/assets/token/file", "text/plain", strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("POST: %s", res.Status)
	}
	req, _ := http.NewRequest("GET", base+"/api/assets/token/file", nil)
	req.Header.Set("X-P0d-Session-Id", "forged")
	req.Header.Set("Authorization", "Bearer nonsense")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || strings.Contains(string(body), "forged") || strings.Contains(string(body), "nonsense") {
		t.Fatalf("asset request: %s %s", res.Status, body)
	}
	// Nothing about serving an asset signs anyone in.
	if n := h.home.LiveSessions(t, auth.DesktopSubject); n != 0 {
		t.Fatalf("live desktop sessions = %d, want 0", n)
	}
}
