package main

import (
	"os"
	"os/exec"
	"slices"
	"syscall"
	"testing"
	"time"
)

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
