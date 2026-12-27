// Package sidecar runs the legacy Node server (apps/server) on loopback while
// something needs it, and stops it after it sits idle.
package sidecar

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// Headers the legacy server trusts from p0d (see apps/server/src/auth/EnvironmentAuth.ts).
const (
	TokenHeader   = "X-P0d-Internal-Token"
	SessionHeader = "X-P0d-Session-Id"
	tokenEnv      = "P0D_INTERNAL_TOKEN"
	// BusyPath reports {"busy": bool} to a request carrying TokenHeader (apps/server/src/http.ts).
	BusyPath = "/api/p0d/busy"
	// proofPath answers a challenge with an HMAC keyed by the token (DESKTOP_READINESS_PROOF_PATH
	// in packages/shared/src/desktopReadinessProof.ts).
	proofPath = "/.well-known/t3/desktop-readiness"
	// lifelineEnv tells the server that its stdin ends when p0d is gone, however p0d ended.
	lifelineEnv = "P0D_LIFELINE"
)

const (
	startTimeout = 2 * time.Minute
	stopTimeout  = 10 * time.Second
	// maxFailedBusyChecks in a row mean the server is broken rather than busy.
	maxFailedBusyChecks = 3
)

// proofGrace is how long a listener that answers may take to prove p0d started it.
var proofGrace = 10 * time.Second

var errStopped = errors.New("p0d is shutting down")

// NoRedirect is for requests that carry a token, which a redirect would send elsewhere.
var NoRedirect = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// Status is what the p0d.subscribeStatus stream reports.
type Status struct {
	State string `json:"state"` // stopped | starting | running
	Pid   int    `json:"pid,omitempty"`
	Port  int    `json:"port,omitempty"`
	Users int    `json:"users"`
}

// Manager owns at most one legacy server process.
type Manager struct {
	// Command starts the legacy server; p0d appends --host, --port and --base-dir.
	Command []string
	// BaseDir is passed as --base-dir; the server keeps its state in BaseDir/userdata.
	BaseDir     string
	IdleTimeout time.Duration
	Logger      *log.Logger
	// Desktop is the optional pair of private Electron pipes (events, commands).
	Desktop []*os.File
	// Output receives the legacy server's stdout and stderr.
	Output io.Writer
	// OnReady runs each time a server has started, before anyone gets its address.
	OnReady func()

	mu      sync.Mutex
	closed  bool
	proc    *process
	users   int
	idle    *time.Timer
	changed chan struct{}
}

// Endpoint is a running legacy server.
type Endpoint struct {
	Addr string
	// Token is the secret only p0d and this one server process know.
	Token string
}

type process struct {
	cmd    *exec.Cmd
	port   int
	token  string
	ready  chan struct{}
	exited chan struct{}
	err    error
	// Guarded by Manager.mu.
	stopping         bool
	failedBusyChecks int
}

// New prepares a manager; nothing starts until Acquire.
func New(command []string, baseDir string, idle time.Duration) *Manager {
	return &Manager{
		Command:     command,
		BaseDir:     baseDir,
		IdleTimeout: idle,
		Logger:      log.New(os.Stderr, "p0d: ", log.LstdFlags),
		Output:      os.Stderr,
		changed:     make(chan struct{}),
	}
}

// Acquire starts the server if needed and holds it until release is called.
func (m *Manager) Acquire(ctx context.Context) (endpoint Endpoint, release func(), err error) {
	m.mu.Lock()
	for m.proc != nil && m.proc.stopping && !m.closed {
		exited := m.proc.exited
		m.mu.Unlock()
		select {
		case <-exited:
		case <-ctx.Done():
			return Endpoint{}, nil, ctx.Err()
		}
		m.mu.Lock()
	}
	if m.closed {
		m.mu.Unlock()
		return Endpoint{}, nil, errStopped
	}
	if m.idle != nil {
		m.idle.Stop()
		m.idle = nil
	}
	p := m.proc
	if p == nil {
		if p, err = m.start(); err != nil {
			m.mu.Unlock()
			return Endpoint{}, nil, err
		}
	}
	m.users++
	m.notifyLocked()
	m.mu.Unlock()

	var once sync.Once
	release = func() { once.Do(m.release) }
	select {
	case <-p.ready:
		if p.err != nil {
			release()
			return Endpoint{}, nil, p.err
		}
		return Endpoint{Addr: "127.0.0.1:" + strconv.Itoa(p.port), Token: p.token}, release, nil
	case <-ctx.Done():
		release()
		return Endpoint{}, nil, ctx.Err()
	}
}

func (m *Manager) release() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.users--
	m.notifyLocked()
	if m.users > 0 || m.proc == nil {
		return
	}
	m.armIdleLocked(m.proc)
}

// armIdleLocked stops p after IdleTimeout with no users, unless it reports
// work (a turn can outlive the request that started it) or a linked relay. Caller holds m.mu.
func (m *Manager) armIdleLocked(p *process) {
	var t *time.Timer
	current := func() bool { return m.proc == p && m.users == 0 && m.idle == t }
	t = time.AfterFunc(m.IdleTimeout, func() {
		busy, err := m.busy(p)
		m.mu.Lock()
		if !current() {
			m.mu.Unlock()
			return
		}
		if err != nil {
			p.failedBusyChecks++
			busy = p.failedBusyChecks < maxFailedBusyChecks
			m.Logger.Printf("legacy server busy check %d of %d failed: %v", p.failedBusyChecks, maxFailedBusyChecks, err)
		} else {
			p.failedBusyChecks = 0
		}
		if busy {
			m.Logger.Printf("legacy server idle for %s but may still be needed, keeping it", m.IdleTimeout)
			m.armIdleLocked(p)
			m.mu.Unlock()
			return
		}
		m.idle = nil
		p.stopping = true
		m.mu.Unlock()
		m.Logger.Printf("legacy server idle for %s, stopping it", m.IdleTimeout)
		m.stopProcess(p)
	})
	m.idle = t
}

// busy asks the legacy server whether it is needed without a p0d client. Only 404 (a
// server without the route) counts as idle; any other failure is an error, not an answer.
func (m *Manager) busy(p *process) (bool, error) {
	req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d%s", p.port, BusyPath), nil)
	if err != nil {
		return false, err
	}
	req.Header.Set(TokenHeader, p.token)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := NoRedirect.Do(req.WithContext(ctx))
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return false, nil
	}
	if res.StatusCode != http.StatusOK {
		return false, errors.New(res.Status)
	}
	var body struct {
		Busy bool `json:"busy"`
	}
	err = json.NewDecoder(res.Body).Decode(&body)
	return body.Busy, err
}

// Status reports the current state and a channel closed on the next change.
func (m *Manager) Status() (Status, <-chan struct{}) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := Status{State: "stopped", Users: m.users}
	if p := m.proc; p != nil {
		s.State, s.Port = "starting", p.port
		if p.cmd.Process != nil {
			s.Pid = p.cmd.Process.Pid
		}
		select {
		case <-p.ready:
			s.State = "running"
		default:
		}
	}
	return s, m.changed
}

func (m *Manager) notifyLocked() {
	close(m.changed)
	m.changed = make(chan struct{})
}

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

// start launches the process. Caller holds m.mu.
func (m *Manager) start() (*process, error) {
	port, err := freePort()
	if err != nil {
		return nil, err
	}
	args := append(append([]string{}, m.Command[1:]...),
		"--host", "127.0.0.1", "--port", strconv.Itoa(port), "--base-dir", m.BaseDir)
	secret := make([]byte, 32)
	rand.Read(secret)
	token := hex.EncodeToString(secret)
	cmd := exec.Command(m.Command[0], args...)
	cmd.Env = append(os.Environ(), tokenEnv+"="+token, lifelineEnv+"=stdin", "T3CODE_NO_BROWSER=1")
	cmd.Stdout, cmd.Stderr = m.Output, m.Output
	if len(m.Desktop) == 2 {
		cmd.ExtraFiles = m.Desktop
		cmd.Env = append(cmd.Env, "P0D_DESKTOP_CHANNEL=1")
	} else {
		cmd.Env = append(cmd.Env, "P0D_DESKTOP_CHANNEL=0")
	}
	// Nothing is written to it. The OS closes it with p0d, on every platform and after a kill too.
	if _, err := cmd.StdinPipe(); err != nil {
		return nil, fmt.Errorf("start legacy server: %w", err)
	}
	// The desktop owns the pipes for p0d's lifetime, but its subscription
	// (including local approvals) must last only as long as one sidecar.
	// A leading newline separates the marker from a truncated last command.
	disconnected := func() {}
	if len(cmd.ExtraFiles) == 2 {
		commands := cmd.ExtraFiles[1]
		if _, err := io.WriteString(commands, "p0d:connected\n"); err != nil {
			return nil, fmt.Errorf("desktop channel: %w", err)
		}
		disconnected = func() { _, _ = io.WriteString(commands, "\np0d:disconnected\n") }
	}
	if err := cmd.Start(); err != nil {
		disconnected()
		return nil, fmt.Errorf("start legacy server: %w", err)
	}
	m.Logger.Printf("started legacy server pid %d on 127.0.0.1:%d", cmd.Process.Pid, port)
	if err := tieToParent(cmd.Process); err != nil {
		m.Logger.Printf("the legacy server will outlive a killed p0d: %v", err)
	}
	p := &process{cmd: cmd, port: port, token: token, ready: make(chan struct{}), exited: make(chan struct{})}
	m.proc = p
	go func() {
		err := cmd.Wait()
		disconnected()
		m.mu.Lock()
		if m.proc == p {
			m.proc = nil
			if m.idle != nil {
				m.idle.Stop()
				m.idle = nil
			}
			m.notifyLocked()
		}
		m.mu.Unlock()
		m.Logger.Printf("legacy server pid %d exited: %v", cmd.Process.Pid, err)
		close(p.exited)
	}()
	go m.awaitReady(p)
	return p, nil
}

// awaitReady polls until the server proves it is the process p0d started. The port is visible
// to other accounts on this machine before the server binds it, so an answer alone is no proof.
func (m *Manager) awaitReady(p *process) {
	defer func() {
		close(p.ready)
		m.mu.Lock()
		m.notifyLocked()
		m.mu.Unlock()
	}()
	client := &http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(startTimeout)
	var firstAnswer time.Time
	for time.Now().Before(deadline) {
		select {
		case <-p.exited:
			p.err = errors.New("legacy server exited during startup")
			return
		case <-time.After(150 * time.Millisecond):
		}
		answered, proven := proveServer(client, p)
		if proven {
			if m.OnReady != nil {
				m.OnReady()
			}
			return
		}
		if answered && firstAnswer.IsZero() {
			firstAnswer = time.Now()
		}
		if !firstAnswer.IsZero() && time.Since(firstAnswer) > proofGrace {
			p.err = fmt.Errorf("the server on 127.0.0.1:%d did not prove that this p0d started it: either it is a different version from p0d (install both from the same release) or another program took the port", p.port)
			m.stopProcess(p)
			return
		}
	}
	p.err = errors.New("legacy server did not start in time")
	m.stopProcess(p)
}

// proveServer sends a fresh challenge and nothing else to whatever listens on p's port.
func proveServer(client *http.Client, p *process) (answered, proven bool) {
	random := make([]byte, 16)
	rand.Read(random)
	challenge := hex.EncodeToString(random)
	res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d%s?challenge=%s", p.port, proofPath, challenge))
	if err != nil {
		return false, false
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, sha256.Size*2+1))
	mac := hmac.New(sha256.New, []byte(p.token))
	mac.Write([]byte("t3-desktop-readiness:" + challenge))
	want := hex.EncodeToString(mac.Sum(nil))
	return true, res.StatusCode == http.StatusOK && hmac.Equal(body, []byte(want))
}

func (m *Manager) stopProcess(p *process) {
	m.mu.Lock()
	p.stopping = true
	m.mu.Unlock()
	proc := p.cmd.Process
	if runtime.GOOS == "windows" {
		proc.Kill()
	} else {
		proc.Signal(syscall.SIGTERM)
	}
	select {
	case <-p.exited:
	case <-time.After(stopTimeout):
		proc.Kill()
		<-p.exited
	}
}

// Stop ends the server, if it runs, for good: a client that retries cannot start another.
func (m *Manager) Stop() {
	m.mu.Lock()
	m.closed = true
	p := m.proc
	m.mu.Unlock()
	if p != nil {
		m.stopProcess(p)
	}
}
