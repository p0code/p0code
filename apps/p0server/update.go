package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const updateRequestName = "update-request.json"
const updaterStateDir = "/var/lib/p0server-updater"
const installedInstaller = "/usr/local/lib/p0server/install.sh"

var releaseVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$`)

type serverUpdate struct {
	State  string    `json:"state"`
	Target string    `json:"target,omitempty"`
	Error  string    `json:"error,omitempty"`
	Output string    `json:"output,omitempty"`
	At     time.Time `json:"at"`
}

type updateRequest struct {
	Version string `json:"version"`
}

type serverUpdater struct {
	dataDir, statusDir, unitDir, installer, version string
	watching                                        func() bool
}

func newServerUpdater(dataDir string) *serverUpdater {
	return &serverUpdater{dataDir: filepath.Clean(dataDir), statusDir: updaterStateDir, unitDir: "/etc/systemd/system", installer: installedInstaller, version: strings.TrimPrefix(version, "v")}
}

func (u *serverUpdater) available() bool {
	if u.dataDir != "/var/lib/p0server" && u.statusDir == updaterStateDir {
		return false
	}
	for _, path := range []string{u.installer, filepath.Join(u.unitDir, "p0server-update.path"), filepath.Join(u.unitDir, "p0server-update.service")} {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	info, err := os.Lstat(u.statusDir)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0200 == 0 {
		return false
	}
	const readAndSearch = 4 | 1
	if syscall.Access(u.statusDir, readAndSearch) != nil {
		return false
	}
	if u.watching != nil {
		return u.watching()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "/usr/bin/systemctl", "show", "p0server-update.path", "p0server.service", "--property=Id,ActiveState,UnitFileState,MainPID").Output()
	active, daemon := false, false
	for _, block := range strings.Split(strings.TrimSpace(string(output)), "\n\n") {
		fields := make(map[string]string)
		for _, line := range strings.Split(block, "\n") {
			key, value, _ := strings.Cut(line, "=")
			fields[key] = value
		}
		switch fields["Id"] {
		case "p0server-update.path":
			active = fields["ActiveState"] == "active" && (fields["UnitFileState"] == "enabled" || fields["UnitFileState"] == "enabled-runtime")
		case "p0server.service":
			daemon = fields["ActiveState"] == "active" && fields["MainPID"] == strconv.Itoa(os.Getpid())
		}
	}
	return err == nil && active && daemon
}

// Pin the directory and refuse symlinks/FIFOs before reading untrusted requests as root.
func readUpdateJSON(dir, name string, value interface{}) (os.FileInfo, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 128<<10 {
		return nil, errors.New("invalid updater file")
	}
	d := json.NewDecoder(io.LimitReader(f, (128<<10)+1))
	if name == updateRequestName {
		d.DisallowUnknownFields()
	}
	if err := d.Decode(value); err != nil {
		return nil, err
	}
	if err := d.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid updater JSON")
	}
	return info, nil
}

func (u *serverUpdater) status() (*serverUpdate, error) {
	var status serverUpdate
	_, err := readUpdateJSON(u.statusDir, "status.json", &status)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		status = serverUpdate{State: "failed", Error: "The last updater result is unreadable. Check journalctl -u p0server-update, then retry.", At: time.Now().UTC()}
	}
	hasStatus := !errors.Is(err, os.ErrNotExist)
	var request updateRequest
	info, err := readUpdateJSON(u.dataDir, updateRequestName, &request)
	if err == nil {
		if hasStatus && status.Target == request.Version && !status.At.Before(info.ModTime()) {
			return &status, nil
		}
		return &serverUpdate{State: "pending", Target: request.Version, At: info.ModTime().UTC()}, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read update request: %w", err)
	}
	if hasStatus {
		if status.State == "running" || status.State == "pending" {
			status.State = "failed"
			status.Error = "The updater stopped before completing its request. Check journalctl -u p0server-update, then retry."
		}
		return &status, nil
	}
	return nil, nil
}

func updateError(w http.ResponseWriter, code int, err error) {
	respond(w, code, map[string]string{"error": err.Error(), "message": err.Error()})
}

func (s service) registerServerUpdate(mux *http.ServeMux) {
	u := s.updater
	if u == nil {
		u = newServerUpdater(s.store.dir)
	}
	s.portalRoute(mux, "POST /api/portal/server/check", func(ctx context.Context, _ http.ResponseWriter, _ *http.Request, _ state) (any, error) {
		if !u.available() || !validUpdateVersion(u.version) {
			return nil, errors.New("Install a release with the systemd updater first.")
		}
		latest, err := checkRelease(ctx, u.version)
		if err != nil {
			return nil, err
		}
		if compareRelease(latest, u.version) <= 0 {
			latest = u.version
		}
		return map[string]string{"version": latest}, nil
	})
	for _, route := range []string{"GET /api/deploy/server", "POST /api/deploy/server/update", "GET /api/portal/server", "POST /api/portal/server/update"} {
		portal := strings.Contains(route, "/portal/")
		mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
			valid, originOK := false, true
			if err := s.store.snapshot(func(st *state) error {
				ok, cookie := authorized(r, st)
				valid = ok && cookie == portal
				if portal && r.Method == http.MethodPost {
					originOK = exactOrigin(r, st.Config)
				}
				return nil
			}); err != nil {
				updateError(w, 500, err)
				return
			}
			if !valid {
				if portal {
					updateError(w, 401, errors.New("portal sign-in required"))
				} else {
					updateError(w, 401, errors.New("deploy token authentication required"))
				}
				return
			}
			if !originOK {
				updateError(w, 403, errors.New("invalid origin"))
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			available := u.available()
			if r.Method == http.MethodGet {
				var status *serverUpdate
				if available {
					var err error
					status, err = u.status()
					if err != nil {
						updateError(w, 500, err)
						return
					}
				}
				respond(w, 200, struct {
					Version   string        `json:"version"`
					CanUpdate bool          `json:"canUpdate"`
					Update    *serverUpdate `json:"update,omitempty"`
				}{u.version, available, status})
				return
			}
			var request updateRequest
			if err := decode(w, r, &request); err != nil || !validUpdateVersion(request.Version) {
				updateError(w, 400, errors.New("version must be a release version without a leading v"))
				return
			}
			if !available {
				updateError(w, 501, errors.New("re-run the p0server installer once to enable updates from p0code"))
				return
			}
			status, err := u.status()
			if err != nil {
				updateError(w, 500, err)
				return
			}
			if status != nil && (status.State == "pending" || status.State == "running") {
				updateError(w, 409, errors.New("a p0server update is already pending or running"))
				return
			}
			if request.Version == u.version {
				respond(w, 200, map[string]string{"state": "done", "target": request.Version})
				return
			}
			if validUpdateVersion(u.version) && compareRelease(request.Version, u.version) < 0 {
				updateError(w, 409, errors.New("the requested release is older than the running p0server"))
				return
			}
			if s.builds != nil && s.builds.hasWork() {
				updateError(w, 409, errors.New("An upload or build is in progress. Wait for it to finish before updating p0server."))
				return
			}
			if err := u.enqueue(request); err != nil {
				if errors.Is(err, os.ErrExist) {
					updateError(w, 409, errors.New("a p0server update is already pending or running"))
				} else {
					updateError(w, 500, err)
				}
				return
			}
			respond(w, 202, map[string]string{"state": "pending", "target": request.Version})
		})
	}
}

func validUpdateVersion(v string) bool {
	return len(v) <= 128 && releaseVersion.MatchString(v)
}

func (u *serverUpdater) enqueue(request updateRequest) error {
	data, err := json.Marshal(request)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(u.dataDir, ".update-request-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// Link publishes a complete request without overwriting a concurrent one.
	if err := os.Link(f.Name(), filepath.Join(u.dataDir, updateRequestName)); err != nil {
		return err
	}
	return syncDirectory(u.dataDir)
}

func syncDirectory(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func compareRelease(a, b string) int {
	baseA, preA, _ := strings.Cut(a, "-")
	baseB, preB, _ := strings.Cut(b, "-")
	compareNumber := func(a, b string) int {
		a, b = strings.TrimLeft(a, "0"), strings.TrimLeft(b, "0")
		if len(a) < len(b) {
			return -1
		}
		if len(a) > len(b) {
			return 1
		}
		return strings.Compare(a, b)
	}
	partsA, partsB := strings.Split(baseA, "."), strings.Split(baseB, ".")
	for i := range partsA {
		if cmp := compareNumber(partsA[i], partsB[i]); cmp != 0 {
			return cmp
		}
	}
	if preA == preB {
		return 0
	}
	if preA == "" {
		return 1
	}
	if preB == "" {
		return -1
	}
	partsA, partsB = strings.Split(preA, "."), strings.Split(preB, ".")
	for i := 0; i < len(partsA) && i < len(partsB); i++ {
		a, b := partsA[i], partsB[i]
		numericA := a != "" && strings.Trim(a, "0123456789") == ""
		numericB := b != "" && strings.Trim(b, "0123456789") == ""
		cmp := strings.Compare(a, b)
		if numericA && numericB {
			cmp = compareNumber(a, b)
		} else if numericA {
			cmp = -1
		} else if numericB {
			cmp = 1
		}
		if cmp != 0 {
			return cmp
		}
	}
	if len(partsA) < len(partsB) {
		return -1
	}
	if len(partsA) > len(partsB) {
		return 1
	}
	return 0
}

func (u *serverUpdater) saveStatus(status serverUpdate) error {
	status.At = time.Now().UTC()
	data, err := json.Marshal(status)
	if err != nil {
		return err
	}
	if err := atomicWrite(filepath.Join(u.statusDir, "status.json"), data, 0640); err != nil {
		return err
	}
	return syncDirectory(u.statusDir)
}

// This entry point has fixed paths and arguments. No request can select a program or URL.
func applyServerUpdate() error {
	if os.Geteuid() != 0 {
		return errors.New("the updater must run as root through p0server-update.service")
	}
	unlock, err := lockFile("/run/p0server-update.lock", syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		return err
	}
	defer unlock()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	u := newServerUpdater("/var/lib/p0server")
	return u.apply(func(target string, output io.Writer) error {
		cmd := exec.CommandContext(ctx, "/bin/sh", installedInstaller, "--version", "v"+target)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		// Let the installer's TERM trap roll back before forcing it to exit.
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
		cmd.WaitDelay = 2 * time.Minute
		cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LANG=C.UTF-8", "P0S_UPDATE_ONLY=1"}
		cmd.Stdout, cmd.Stderr = output, output
		return cmd.Run()
	})
}

func finishServerUpdate() error {
	if os.Geteuid() != 0 {
		return errors.New("the updater must run as root through systemd")
	}
	unlock, err := lockFile("/run/p0server-update.lock", syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		return err
	}
	defer unlock()
	u := newServerUpdater("/var/lib/p0server")
	return u.finish(os.Getenv("SERVICE_RESULT"))
}

func (u *serverUpdater) clearRequest() error {
	root, err := os.OpenRoot(u.dataDir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.Remove(updateRequestName); err != nil && !errors.Is(err, os.ErrNotExist) {
		// Quarantine a malformed directory without following or recursively deleting it.
		if err := root.Rename(updateRequestName, fmt.Sprintf(".rejected-update-%d", time.Now().UnixNano())); err != nil {
			return err
		}
	}
	return syncDirectory(u.dataDir)
}

func (u *serverUpdater) finish(result string) error {
	if result == "success" {
		return nil
	}
	status, err := u.status()
	if err != nil || status == nil {
		status = &serverUpdate{}
	}
	if status.State != "failed" || status.Error == "" {
		status.State = "failed"
		status.Error = "The updater was interrupted (" + result + "). Check journalctl -u p0server-update and rerun the installer if the panel did not recover."
	}
	saveErr := u.saveStatus(*status)
	return errors.Join(saveErr, u.clearRequest())
}

func (u *serverUpdater) apply(install func(string, io.Writer) error) (result error) {
	var request updateRequest
	_, err := readUpdateJSON(u.dataDir, updateRequestName, &request)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	defer func() { result = errors.Join(result, u.clearRequest()) }()
	status := serverUpdate{State: "failed"}
	if err != nil || !validUpdateVersion(request.Version) {
		status.Error = "Invalid update request; choose a release version from p0code."
	} else {
		status.Target = request.Version
		if validUpdateVersion(u.version) && compareRelease(request.Version, u.version) < 0 {
			status.Error = "The requested release is older than the installed p0server."
		} else {
			status.State = "running"
			if err := u.saveStatus(status); err != nil {
				return err
			}
			output := &updateLog{}
			if err := install(request.Version, output); err != nil {
				status.State = "failed"
				status.Error = fmt.Sprintf("p0server update failed (%v). Check the installer output and journalctl -u p0server-update for recovery details.", err)
			} else {
				status.State = "done"
			}
			status.Output = string(bytes.ToValidUTF8(output.data, []byte("?")))
		}
	}
	if err := u.saveStatus(status); err != nil {
		return err
	}
	return nil
}

type updateLog struct{ data []byte }

func (l *updateLog) Write(p []byte) (int, error) {
	_, _ = os.Stdout.Write(p)
	const limit = 16 << 10
	l.data = append(l.data, p...)
	if len(l.data) > limit {
		l.data = l.data[len(l.data)-limit:]
	}
	return len(p), nil
}
