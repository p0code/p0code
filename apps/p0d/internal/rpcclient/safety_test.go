package rpcclient

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestPairingTokenIsNotResentThroughARedirect(t *testing.T) {
	reached := false
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	defer target.Close()
	host := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusTemporaryRedirect))
	defer host.Close()

	if _, err := ExchangePairingToken(t.Context(), host.URL, "one-time", "p0tui"); err == nil || reached {
		t.Fatalf("err %v, redirect followed %v", err, reached)
	}
}

func TestSocketDoesNotFollowARedirect(t *testing.T) {
	reached := false
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	defer target.Close()
	host := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusTemporaryRedirect))
	defer host.Close()

	if _, err := Dial(t.Context(), host.URL, "session", "p0tui"); err == nil || reached {
		t.Fatalf("err %v, redirect followed %v", err, reached)
	}
}

func TestMessageInPartsIsBounded(t *testing.T) {
	old := readLimit
	readLimit = 64
	t.Cleanup(func() { readLimit = old })
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		for ws.Write(r.Context(), websocket.MessageText, []byte(partPrefix+strings.Repeat("x", 30))) == nil {
		}
	}))
	defer host.Close()
	client, err := Dial(t.Context(), host.URL, "", "p0tui")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	select {
	case <-client.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("kept collecting parts")
	}
	if !strings.Contains(client.Err().Error(), "too large") {
		t.Fatal(client.Err())
	}
}

func TestOnlyWebAddressesAreAccepted(t *testing.T) {
	if _, _, err := ParsePairingURL("wss://box.example/pair#token=abc"); err == nil {
		t.Error("accepted a wss pairing link")
	}
	if _, err := Dial(t.Context(), "wss://box.example", "session", "p0tui"); err == nil || !strings.Contains(err.Error(), "unsupported") {
		t.Errorf("Dial = %v", err)
	}
}

func TestSavedSignInsAreTightenedToThisUser(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no Unix file modes")
	}
	dir := filepath.Join(t.TempDir(), "p0tui")
	path := filepath.Join(dir, "credentials.json")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writePrivate(path, Credentials{Token: "session"}); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]os.FileMode{dir: 0o700, path: 0o600} {
		info, err := os.Stat(p)
		if err != nil || info.Mode().Perm() != want {
			t.Fatalf("%s mode = %v, %v; want %v", p, info.Mode().Perm(), err, want)
		}
	}
}

func TestFindLocalHostPrefersP0codeHome(t *testing.T) {
	home := t.TempDir()
	secret := (&LocalHost{userData: filepath.Join(home, "userdata")}).secretPath()
	if err := os.MkdirAll(filepath.Dir(secret), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("P0CODE_HOME", home)
	t.Setenv("T3CODE_HOME", t.TempDir())
	h, err := FindLocalHost()
	if err != nil || h.userData != filepath.Join(home, "userdata") {
		t.Fatalf("FindLocalHost = %+v, %v", h, err)
	}
}
