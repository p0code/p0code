package rpcclient

import (
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ErrNoLocalHost means this machine has no p0code install a local sign-in could use.
var ErrNoLocalHost = errors.New("no p0code install on this machine")

// ErrLocalHostDown means p0code is installed here but its backend is not running.
var ErrLocalHostDown = errors.New("p0code is not running on this machine")

// LocalHost is the p0code install on this machine. A client running as the same OS user
// can read the desktop bootstrap secret (mode 0600) that the GUI hands its backend, and
// signs in with a token derived from it exactly as the desktop app does. Backends accept
// that exchange only from loopback.
type LocalHost struct {
	userData string
}

// FindLocalHost looks for the install where p0code itself does (packages/shared appHome):
// $P0CODE_HOME, $HHHCODE_HOME or $T3CODE_HOME, defaulting to ~/.p0code.
func FindLocalHost() (*LocalHost, error) {
	home := cmp.Or(
		strings.TrimSpace(os.Getenv("P0CODE_HOME")),
		strings.TrimSpace(os.Getenv("HHHCODE_HOME")),
		strings.TrimSpace(os.Getenv("T3CODE_HOME")),
	)
	if home == "" {
		dir, err := os.UserHomeDir()
		if err != nil {
			return nil, ErrNoLocalHost
		}
		home = filepath.Join(dir, ".p0code")
	}
	h := &LocalHost{userData: filepath.Join(home, "userdata")}
	if _, err := os.Stat(h.secretPath()); err != nil {
		return nil, ErrNoLocalHost
	}
	return h, nil
}

func (h *LocalHost) secretPath() string {
	return filepath.Join(h.userData, "secrets", "desktop-bootstrap-secret")
}

// Running lists the reachable backends, p0d first, then the server the GUI started.
// Ports change on every launch, so callers ask again after a lost connection.
func (h *LocalHost) Running() []string {
	var ready struct {
		PID int    `json:"pid"`
		URL string `json:"url"`
	}
	var runtime struct {
		PID    int    `json:"pid"`
		Origin string `json:"origin"`
	}
	readJSON(filepath.Join(h.userData, "p0d-ready.json"), &ready)
	readJSON(filepath.Join(h.userData, "server-runtime.json"), &runtime)
	var up []string
	for _, c := range []struct {
		pid    int
		origin string
		proves bool
	}{{ready.PID, ready.URL, true}, {runtime.PID, runtime.Origin, false}} {
		// A dead backend leaves its file behind and another process may now own the
		// port; it must not receive the bootstrap token or a saved session.
		if !processAlive(c.pid) {
			continue
		}
		u, err := url.Parse(c.origin)
		if c.origin == "" || err != nil || u.Host == "" {
			continue
		}
		if conn, err := net.DialTimeout("tcp", u.Host, time.Second); err == nil {
			conn.Close()
			// The pid may have been reused too, so p0d proves it holds this install's secret.
			// The Node server's proof uses a secret of its own launch, which is not on disk.
			if c.proves && !h.isOurs(c.origin) {
				continue
			}
			up = append(up, strings.TrimSuffix(c.origin, "/"))
		}
	}
	return up
}

// isOurs asks origin for a proof only a holder of the desktop bootstrap secret can give.
func (h *LocalHost) isOurs(origin string) bool {
	secret, err := os.ReadFile(h.secretPath())
	if err != nil {
		return false
	}
	challenge := rand.Text()
	client := http.Client{
		Timeout:       2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Get(strings.TrimSuffix(origin, "/") + "/.well-known/t3/desktop-readiness?challenge=" + challenge)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	proof, err := io.ReadAll(io.LimitReader(res.Body, 256))
	if err != nil || res.StatusCode != http.StatusOK {
		return false
	}
	want := desktopMAC(strings.TrimSpace(string(secret)), "t3-desktop-readiness:"+challenge)
	return hmac.Equal([]byte(strings.TrimSpace(string(proof))), []byte(want))
}

// Pick returns the first of urls that serves the whole API. A p0d started without
// --legacy-server answers only sign-in and its own status, so it is skipped; the
// session token is valid on every backend of the install.
func Pick(ctx context.Context, urls []string, token string) (string, error) {
	for _, u := range urls {
		full, err := servesEverything(ctx, u, token)
		if errors.Is(err, ErrUnauthorized) {
			return "", err
		}
		if err == nil && full {
			return u, nil
		}
	}
	return "", ErrLocalHostDown
}

func servesEverything(ctx context.Context, origin, token string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	c, err := Dial(ctx, origin, token, "tui")
	if err != nil {
		return false, err
	}
	defer c.Close()
	var status struct {
		Legacy json.RawMessage `json:"legacy"`
	}
	got := false
	sctx, stop := context.WithCancel(ctx)
	defer stop()
	err = c.Stream(sctx, "p0d.subscribeStatus", nil, func(v json.RawMessage) {
		got = json.Unmarshal(v, &status) == nil
		stop()
	})
	if !got {
		// Only p0d has this method, so a failure means the full server answered.
		var failure *Failure
		return errors.As(err, &failure), nil
	}
	return len(status.Legacy) > 0 && string(status.Legacy) != "null", nil
}

// SignIn trades the current desktop bootstrap token for a session on origin.
func (h *LocalHost) SignIn(ctx context.Context, origin, label string) (*Credentials, error) {
	secret, err := os.ReadFile(h.secretPath())
	if err != nil {
		return nil, err
	}
	creds, err := ExchangePairingToken(ctx, origin, desktopBootstrapToken(strings.TrimSpace(string(secret)), time.Now()), label)
	if err != nil {
		return nil, err
	}
	creds.Local = true
	return creds, nil
}

// desktopBootstrapToken mirrors currentDesktopBootstrapToken in
// packages/shared/src/desktopBootstrapToken.ts: the HMAC is keyed with the secret's text.
func desktopBootstrapToken(secret string, now time.Time) string {
	const window = 12 * time.Hour
	return desktopMAC(secret, "t3-desktop-bootstrap:"+strconv.FormatInt(now.UnixMilli()/window.Milliseconds(), 10))
}

func desktopMAC(secret, message string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(message))
	return hex.EncodeToString(mac.Sum(nil))
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}
