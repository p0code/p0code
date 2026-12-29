package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"syscall"
	"time"
)

const defaultSnippet = "/etc/caddy/conf.d/p0server.caddy"
const defaultConfig = "/etc/caddy/Caddyfile"

type config struct {
	BaseDomain string `json:"base-domain"`
	TLS        bool   `json:"tls"`
	Admin      string `json:"admin-subdomain"`
	CrowdSec   string `json:"crowdsec,omitempty"`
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
	// Set by an administrator: a second secret that lets this token change public ports unreviewed.
	PortGrantHash string `json:"portGrantHash,omitempty"`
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
	AnalyticsSince time.Time    `json:",omitzero"`
	WAF            bool         `json:",omitempty"`
	BlockedIPs     []string     `json:",omitempty"`
	History        []event      `json:",omitempty"`
	label          string       // history name for the change in progress
	Domains        []string     `json:",omitempty"`
	CloudflareOnly bool         `json:",omitempty"`
	Storage        []string     `json:",omitempty"` // container paths kept in named volumes
	PublicPorts    []publicPort `json:",omitempty"`
	SignInKey      string       `json:",omitempty"`
	Database       string       `json:",omitempty"` // linked entry of state.Databases
	link           databaseLink
	migration      *storageMigration // only while replacing a container to copy one folder
	Subdomain      string
	ID             string
	Current        revision
	Previous       *revision
}
type state struct {
	writer       *stateWriter
	Provider     signInProvider `json:",omitzero"`
	Admins       adminList      `json:",omitzero"`
	AuthEpoch    string         `json:",omitempty"`
	Config       config
	Apps         map[string]app
	Codes        []credential
	Tokens       []credential
	PortRequests []portRequest `json:",omitempty"`
	Snippet      string
	CaddyConfig  string
	Listen       string
	Databases    map[string]database `json:",omitempty"`
}
type store struct{ dir string }

// flock blocks an OS thread, and enough of those end the process. Only one goroutine
// waits there; the rest queue here.
var lockQueue sync.Mutex

func lockFile(path string, flags int) (func(), error) {
	if flags&syscall.LOCK_NB == 0 {
		lockQueue.Lock()
		defer lockQueue.Unlock()
	}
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
	writer := &stateWriter{store: s, unlock: unlock}
	defer func() {
		if writer.unlock != nil {
			writer.unlock()
		}
		// Keep the app reservation but let unrelated deployments and sign-ins proceed
		// while Docker gives the retired app time to finish outstanding requests.
		if writer.retire != nil {
			writer.retire()
		}
		if writer.releaseApp != nil {
			writer.releaseApp()
		}
	}()
	st, err := s.read()
	if err != nil {
		return err
	}
	st.writer = writer
	defer func() { st.writer = nil }()
	return fn(&st)
}

type stateWriter struct {
	store      store
	unlock     func()
	releaseApp func()
	retire     func()
}

// Never wait for an app while holding state.lock. The app owner needs it to commit.
func (st *state) claimApp(name string) error {
	w := st.writer
	if w == nil {
		return nil
	}
	if !appPattern.MatchString(name) {
		return errors.New("invalid app name")
	}
	unlock, err := lockFile(filepath.Join(w.store.dir, "app-"+name+".lock"), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return errors.New("another deployment or action is in progress for this app")
	}
	if err == nil {
		w.releaseApp = unlock
	}
	return err
}

// Keep the app reservation through Docker work, then merge only into fresh state.
// No route or committed container may be changed while the writer is released.
func (st *state) prepareApp(name, subdomain string, work func() error) error {
	w := st.writer
	if w == nil {
		return work()
	}
	w.unlock()
	w.unlock = nil
	workErr := work()
	unlock, err := lockFile(filepath.Join(w.store.dir, "state.lock"), syscall.LOCK_EX)
	if err != nil {
		return errors.Join(workErr, err)
	}
	w.unlock = unlock
	if workErr != nil {
		return workErr
	}
	fresh, err := w.store.read()
	if err != nil {
		return err
	}
	if st.Config != fresh.Config || st.AuthEpoch != fresh.AuthEpoch || !reflect.DeepEqual(st.Provider, fresh.Provider) || !reflect.DeepEqual(st.Admins, fresh.Admins) || !reflect.DeepEqual(st.Apps[name], fresh.Apps[name]) {
		return errors.New("app or server configuration changed during deployment; retry")
	}
	if err := fresh.available(subdomain, name); err != nil {
		return err
	}
	fresh.writer = w
	*st = fresh
	return nil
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
