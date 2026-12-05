package auth

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// A home moved from ~/.hhh to ~/.p0code must keep reading the keychain entries the
// server wrote before the move.
func TestCredentialNamespaceKeepsPreRenameHash(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	home = resolvePath(home)
	old := sha256.Sum256([]byte(filepath.Join(home, ".hhh", "userdata", "secrets")))
	got := credentialNamespace(filepath.Join(home, ".p0code", "userdata", "secrets"))
	if want := hex.EncodeToString(old[:])[:16]; got != want {
		t.Fatalf("namespace = %s, want the pre-rename %s", got, want)
	}
	other := filepath.Join(home, "elsewhere", "secrets")
	sum := sha256.Sum256([]byte(other))
	if got := credentialNamespace(other); got != hex.EncodeToString(sum[:])[:16] {
		t.Fatalf("a home outside ~/.p0code changed namespace: %s", got)
	}
}

func TestKeychainOnlyWhenAskedFor(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, keychainMarkerFile), []byte("macOS Keychain\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HHHCODE_SECRET_BACKEND", "")
	for _, backend := range []string{"", "auto", "file"} {
		t.Setenv("P0CODE_SECRET_BACKEND", backend)
		if keychainBacked(dir) {
			t.Fatalf("backend %q would read the keychain", backend)
		}
	}
	t.Setenv("P0CODE_SECRET_BACKEND", "keychain")
	if !keychainBacked(dir) {
		t.Fatal("an explicit keychain backend was ignored")
	}
}

func TestUnansweredLookupDoesNotHoldCallers(t *testing.T) {
	reads := &boundedReads{wait: 10 * time.Millisecond, retry: time.Hour}
	var lookups atomic.Int32
	answer := make(chan struct{})
	lookup := func() ([]byte, error) {
		lookups.Add(1)
		<-answer
		return []byte("key"), nil
	}
	for range 3 {
		if _, err := reads.await("k", lookup); !errors.Is(err, errKeychainWaiting) {
			t.Fatalf("err = %v, want errKeychainWaiting", err)
		}
	}
	close(answer)
	<-reads.reads["k"].done
	got, err := reads.await("k", lookup)
	if err != nil || string(got) != "key" {
		t.Fatalf("got %q, %v after the late answer", got, err)
	}
	if n := lookups.Load(); n != 1 {
		t.Fatalf("prompted %d times, want 1", n)
	}
}

func TestRefusedLookupIsNotRepeatedAtOnce(t *testing.T) {
	reads := &boundedReads{wait: time.Second, retry: time.Hour}
	var lookups atomic.Int32
	refused := errors.New("refused")
	lookup := func() ([]byte, error) {
		lookups.Add(1)
		return nil, refused
	}
	for range 2 {
		if _, err := reads.await("k", lookup); !errors.Is(err, refused) {
			t.Fatalf("err = %v, want the refusal", err)
		}
	}
	if n := lookups.Load(); n != 1 {
		t.Fatalf("prompted %d times, want 1", n)
	}
	reads.retry = 0
	reads.await("k", lookup)
	if n := lookups.Load(); n != 2 {
		t.Fatalf("looked up %d times after the retry delay, want 2", n)
	}
}

func TestNoNewSigningKeyForAKeychainHome(t *testing.T) {
	t.Setenv("HHHCODE_SECRET_BACKEND", "")
	for _, backend := range []string{"", "file"} {
		t.Setenv("P0CODE_SECRET_BACKEND", backend)
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, keychainMarkerFile), []byte("macOS Keychain\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		a := &Authenticator{secretsDir: dir}
		if _, err := a.issuingKey(); err == nil {
			t.Fatalf("backend %q minted a key over the one in the keychain", backend)
		}
		if _, err := os.Stat(filepath.Join(dir, signingSecretName+".bin")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("a signing key file appeared: %v", err)
		}
	}
	fresh := &Authenticator{secretsDir: t.TempDir()}
	if key, err := fresh.issuingKey(); err != nil || len(key) != 32 {
		t.Fatalf("a home without a marker got %d bytes, %v", len(key), err)
	}
}
