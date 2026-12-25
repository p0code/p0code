package main

import (
	"bufio"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"p0d/internal/sidecar/sidecartest"
)

// The test binary doubles as p0d and as its legacy server.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "legacy":
			sidecartest.Serve(http.NotFoundHandler())
		case "serve":
			main()
			return
		}
	}
	os.Exit(m.Run())
}

// startWithLegacy runs p0d with its legacy server up. Both hold the write end of stderr.
func startWithLegacy(t *testing.T) (p0d *exec.Cmd, stderr io.ReadCloser) {
	t.Helper()
	home := filepath.Join(t.TempDir(), "userdata")
	p0d = exec.Command(os.Args[0], "serve", "--home", home, "--legacy-server", `"`+os.Args[0]+`" legacy`)
	stderr, err := p0d.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := p0d.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { p0d.Process.Kill() })
	line, err := bufio.NewReaderSize(stderr, 16).ReadString('\n')
	_, url, found := strings.Cut(strings.TrimSpace(line), "listening on ")
	if err != nil || !found {
		t.Fatalf("p0d said %q: %v", line, err)
	}
	res, err := http.Get(url + "/")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("legacy server answered %s", res.Status)
	}
	return p0d, stderr
}

func TestShutdownWithoutStderrReader(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no SIGTERM or SIGPIPE")
	}
	p0d, stderr := startWithLegacy(t)
	stderr.Close()
	p0d.Process.Signal(syscall.SIGTERM)
	if err := p0d.Wait(); err != nil {
		t.Fatalf("p0d did not shut down cleanly: %v", err)
	}
}

func TestLegacyServerEndsWithKilledP0d(t *testing.T) {
	p0d, stderr := startWithLegacy(t)
	p0d.Process.Kill()
	ended := make(chan struct{})
	go func() {
		io.Copy(io.Discard, stderr)
		close(ended)
	}()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Fatal("the legacy server outlived p0d")
	}
}

func TestSplitCommand(t *testing.T) {
	cases := map[string][]string{
		`node /opt/p0d/legacy/bin.mjs serve`:             {"node", "/opt/p0d/legacy/bin.mjs", "serve"},
		`"C:\Program Files\node.exe" 'a b' "say \"hi\""`: {`C:\Program Files\node.exe`, "a b", `say "hi"`},
		``: nil,
	}
	for line, want := range cases {
		got, err := splitCommand(line)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("splitCommand(%q) = %q, %v; want %q", line, got, err, want)
		}
	}
	if _, err := splitCommand(`node "unterminated`); err == nil {
		t.Error("unterminated quote accepted")
	}
}

func TestWatchParentStopsWhenTheProcessIsGone(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Skip("no sleep command")
	}
	stop := make(chan os.Signal, 1)
	go watchParent(cmd.Process.Pid, 20*time.Millisecond, stop)
	select {
	case <-stop:
		t.Fatal("stopped while the parent was alive")
	case <-time.After(100 * time.Millisecond):
	}
	cmd.Process.Kill()
	cmd.Wait()
	select {
	case sig := <-stop:
		if sig != syscall.SIGTERM {
			t.Fatalf("got %v", sig)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("still running after the parent exited")
	}
}
