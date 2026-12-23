package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const defaultSnippet = "/etc/caddy/conf.d/p0server.caddy"
const defaultConfig = "/etc/caddy/Caddyfile"

type config struct {
	BaseDomain string `json:"base-domain"`
	TLS        bool   `json:"tls"`
	Admin      string `json:"admin-subdomain"`
}
type credential struct {
	DeployPairHash    string    `json:"deployPairHash,omitempty"`
	DeployPairExpires time.Time `json:"deployPairExpires,omitzero"`
	ID                string    `json:"id"`
	Label             string    `json:"label,omitempty"`
	Hash              string    `json:"hash"`
	Expires           time.Time `json:"expires,omitempty"`
	Session           bool      `json:"session,omitempty"`
	// Set on portal sessions created through the OAuth provider.
	Email    string `json:"email,omitempty"`
	Username string `json:"username,omitempty"`
}
type revision struct {
	Image         string
	ImageID       string
	Port          int
	HostPort      int
	PortAutomatic bool `json:",omitempty"`
	Env           map[string]string
	At            time.Time
}

// One entry per change made to an app, newest last.
type event struct {
	Action string    `json:"action"`
	Image  string    `json:"image"`
	At     time.Time `json:"at"`
}
type adminList struct {
	Emails    []string `json:"emails"`
	Usernames []string `json:"usernames"`
}
type app struct {
	History   []event  `json:",omitempty"`
	label     string   // history name for the change in progress
	Domains   []string `json:",omitempty"`
	SignInKey string   `json:",omitempty"`
	Subdomain string
	ID        string
	Current   revision
	Previous  *revision
}
type state struct {
	Provider    signInProvider `json:",omitzero"`
	Admins      adminList      `json:",omitzero"`
	AuthEpoch   string         `json:",omitempty"`
	Config      config
	Apps        map[string]app
	Codes       []credential
	Tokens      []credential
	Snippet     string
	CaddyConfig string
	Listen      string
}
type store struct{ dir string }

func lockFile(path string, flags int) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), flags); err != nil {
		f.Close()
		return nil, err
	}
	return func() { f.Close() }, nil
}

func (s store) access(fn func(*state) error) error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return err
	}
	unlock, err := lockFile(filepath.Join(s.dir, "state.lock"), syscall.LOCK_EX)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := s.read()
	if err != nil {
		return err
	}
	return fn(&st)
}

func (s store) snapshot(fn func(*state) error) error {
	st, err := s.read()
	if err != nil {
		return err
	}
	return fn(&st)
}

// Atomic state replacement lets auth read committed configuration without the deployment lock.
func (s store) read() (state, error) {
	path := filepath.Join(s.dir, "state.json")
	st := state{Apps: map[string]app{}, Snippet: defaultSnippet, CaddyConfig: defaultConfig}
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(data, &st); err != nil {
			return state{}, fmt.Errorf("read state: %w", err)
		}
	case !errors.Is(err, os.ErrNotExist):
		return state{}, err
	}
	return st, nil
}

func (s store) prepare(st *state) (func() error, func(), error) {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return nil, nil, err
	}
	commit, cleanup, err := prepareAtomic(filepath.Join(s.dir, "state.json"), data, 0600)
	if err != nil {
		return nil, nil, storageError("save server state", err)
	}
	return commit, cleanup, nil
}

func (s store) save(st *state) error {
	commit, cleanup, err := s.prepare(st)
	if err != nil {
		return err
	}
	defer cleanup()
	return commit()
}

func atomicWrite(path string, data []byte, mode os.FileMode) error {
	commit, cleanup, err := prepareAtomic(path, data, mode)
	if err != nil {
		return err
	}
	defer cleanup()
	return commit()
}

// Prepare all bytes before the caller switches traffic; commit publishes the rename and syncs its directory.
func prepareAtomic(path string, data []byte, mode os.FileMode) (commit func() error, cleanup func(), err error) {
	f, err := os.CreateTemp(filepath.Dir(path), ".p0server-*")
	if err != nil {
		return nil, nil, err
	}
	discard := func() { f.Close(); os.Remove(f.Name()) }
	defer func() {
		if err != nil {
			discard()
		}
	}()
	if err = f.Chmod(mode); err != nil {
		return nil, nil, err
	}
	if _, err = f.Write(data); err != nil {
		return nil, nil, err
	}
	if err = f.Sync(); err != nil {
		return nil, nil, err
	}
	if err = f.Close(); err != nil {
		return nil, nil, err
	}
	return func() error {
		dir, err := os.Open(filepath.Dir(path))
		if err != nil {
			return err
		}
		defer dir.Close()
		if err := os.Rename(f.Name(), path); err != nil {
			return err
		}
		// The rename is visible. Returning a failure now would roll back routes alone.
		if err := dir.Sync(); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: rename committed but crash durability uncertain:", path, err)
		}
		return nil
	}, discard, nil
}

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}
