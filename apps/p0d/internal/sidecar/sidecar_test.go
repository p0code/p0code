package sidecar

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"p0d/internal/sidecar/sidecartest"
)

// The test binary doubles as the legacy server when P0D_FAKE_LEGACY names a behavior.
func TestMain(m *testing.M) {
	switch os.Getenv("P0D_FAKE_LEGACY") {
	case "":
		os.Exit(m.Run())
	case "unproven":
		serveUnproven()
	case "slow-stop":
		serveSlowStop()
	case "desktop":
		if os.Getenv("P0D_DESKTOP_CHANNEL") != "1" {
			log.Fatal("desktop channel disabled")
		}
		events := os.NewFile(3, "events")
		commands := os.NewFile(4, "commands")
		if _, err := io.CopyN(commands, events, 1); err != nil {
			log.Fatal(err)
		}
		sidecartest.Serve(http.NotFoundHandler())
	case "headless":
		if os.Getenv("P0D_DESKTOP_CHANNEL") != "0" {
			log.Fatal("headless server did not disable the desktop channel")
		}
		sidecartest.Serve(http.NotFoundHandler())
	default:
		serveBusyCheck(os.Getenv("P0D_FAKE_LEGACY"))
	}
}

// serveUnproven answers like a server p0d did not start, and logs what it was sent.
func serveUnproven() {
	port := ""
	for i, arg := range os.Args {
		if arg == "--port" {
			port = os.Args[i+1]
		}
	}
	http.ListenAndServe("127.0.0.1:"+port, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		record(r.Method + " " + r.URL.Path + " " + r.Header.Get(TokenHeader) + string(body) + "\n")
		w.Write([]byte("{}"))
	}))
}

// serveSlowStop closes its listener on SIGTERM and lives on until its stdin says otherwise.
func serveSlowStop() {
	term := make(chan os.Signal, 1)
	signal.Notify(term, syscall.SIGTERM)
	port := ""
	for i, arg := range os.Args {
		if arg == "--port" {
			port = os.Args[i+1]
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+proofPath, sidecartest.Prove)
	go http.Serve(listener, mux)
	<-term
	listener.Close()
	record("closed\n")
	time.Sleep(500 * time.Millisecond)
}

// serveBusyCheck answers the busy check with status, and logs each one.
func serveBusyCheck(status string) {
	codes := map[string]int{"busy-404": 404, "busy-500": 500, "busy-302": 302}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /elsewhere", func(http.ResponseWriter, *http.Request) { record("followed\n") })
	mux.HandleFunc("GET "+BusyPath, func(w http.ResponseWriter, r *http.Request) {
		record("check\n")
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(codes[status])
	})
	sidecartest.Serve(mux)
}

func record(line string) {
	f, err := os.OpenFile(os.Getenv("P0D_FAKE_LEGACY_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		log.Fatal(err)
	}
	f.WriteString(line)
	f.Close()
}

func fakeLegacy(t *testing.T, behavior string, idle time.Duration) (m *Manager, logPath string) {
	t.Helper()
	logPath = filepath.Join(t.TempDir(), "log")
	t.Setenv("P0D_FAKE_LEGACY", behavior)
	t.Setenv("P0D_FAKE_LEGACY_LOG", logPath)
	m = New([]string{os.Args[0]}, t.TempDir(), idle)
	m.Logger = log.New(io.Discard, "", 0)
	t.Cleanup(m.Stop)
	return m, logPath
}

func waitForStop(t *testing.T, m *Manager) {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		status, changed := m.Status()
		if status.State == "stopped" {
			return
		}
		select {
		case <-changed:
		case <-deadline:
			t.Fatalf("legacy server never stopped: %+v", status)
		}
	}
}

func TestUnprovenServerGetsNothing(t *testing.T) {
	oldGrace := proofGrace
	proofGrace = 100 * time.Millisecond
	t.Cleanup(func() { proofGrace = oldGrace })
	m, logPath := fakeLegacy(t, "unproven", time.Hour)
	if endpoint, _, err := m.Acquire(t.Context()); err == nil || !strings.Contains(err.Error(), "did not prove") {
		t.Fatalf("Acquire = %+v, %v", endpoint, err)
	}
	seen, _ := os.ReadFile(logPath)
	for line := range strings.Lines(string(seen)) {
		if line != "GET "+proofPath+" \n" {
			t.Errorf("unproven server was sent %q", line)
		}
	}
}

func TestStoppingServerIsReplaced(t *testing.T) {
	m, logPath := fakeLegacy(t, "slow-stop", 10*time.Millisecond)
	first, release, err := m.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	release()
	for { // The idle stop has begun once the listener is closed.
		if seen, _ := os.ReadFile(logPath); len(seen) > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	second, release, err := m.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	conn, err := net.Dial("tcp", second.Addr)
	if err != nil {
		t.Fatalf("got a server that is stopping: %v", err)
	}
	conn.Close()
	if first.Token == second.Token {
		t.Error("two server processes share a token")
	}
}

func TestStopIsFinal(t *testing.T) {
	m, _ := fakeLegacy(t, "busy-404", time.Hour)
	_, release, err := m.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	release()
	m.Stop()
	if _, _, err := m.Acquire(context.Background()); !errors.Is(err, errStopped) {
		t.Fatalf("Acquire after Stop = %v", err)
	}
}

func TestFailedBusyChecks(t *testing.T) {
	for behavior, checks := range map[string]int{"busy-404": 1, "busy-500": maxFailedBusyChecks, "busy-302": maxFailedBusyChecks} {
		t.Run(behavior, func(t *testing.T) {
			m, logPath := fakeLegacy(t, behavior, 10*time.Millisecond)
			_, release, err := m.Acquire(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			release()
			waitForStop(t, m)
			seen, _ := os.ReadFile(logPath)
			if got := strings.Count(string(seen), "check"); got != checks {
				t.Errorf("stopped after %d checks, want %d", got, checks)
			}
			if strings.Contains(string(seen), "followed") {
				t.Error("followed a redirect with the token")
			}
		})
	}
}

func TestOnReadyRunsForEveryStart(t *testing.T) {
	m, _ := fakeLegacy(t, "busy-404", 10*time.Millisecond)
	var ready atomic.Int32
	m.OnReady = func() { ready.Add(1) }
	for want := int32(1); want <= 2; want++ {
		_, release, err := m.Acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if got := ready.Load(); got != want {
			t.Fatalf("OnReady ran %d times before start %d was handed out", got, want)
		}
		release()
		waitForStop(t, m)
	}
}

func TestDesktopChannel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not support exec.Cmd.ExtraFiles")
	}
	t.Run("headless overrides inherited flag", func(t *testing.T) {
		t.Setenv("P0D_DESKTOP_CHANNEL", "1")
		m, _ := fakeLegacy(t, "headless", time.Hour)
		_, release, err := m.Acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		release()
	})
	t.Run("pipes survive idle stop", func(t *testing.T) {
		t.Setenv("P0D_DESKTOP_CHANNEL", "0")
		events, send, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer events.Close()
		defer send.Close()
		receive, commands, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer receive.Close()
		defer commands.Close()

		m, _ := fakeLegacy(t, "desktop", 10*time.Millisecond)
		m.Desktop = []*os.File{events, commands}
		for _, event := range []byte("ab") {
			if _, err := send.Write([]byte{event}); err != nil {
				t.Fatal(err)
			}
			_, release, err := m.Acquire(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			release()
			waitForStop(t, m)
		}
		commands.Close()
		got, err := io.ReadAll(receive)
		want := "p0d:connected\na\np0d:disconnected\np0d:connected\nb\np0d:disconnected\n"
		if err != nil || string(got) != want {
			t.Fatalf("desktop replies = %q, %v, want %q", got, err, want)
		}
	})
}
