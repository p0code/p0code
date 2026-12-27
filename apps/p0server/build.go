package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Images built here from an uploaded project. They exist only on this machine, so deploys
// never try to pull them.
const builtImagePrefix = "p0s-build/"

const (
	buildPath       = "/api/deploy/docker/builds"
	maxBuildContext = 2 << 30
	buildTimeout    = 30 * time.Minute
	buildOutputTail = 64 << 10
	keptBuilds      = 50
	pendingBuilds   = 3
)

var dockerfilePattern = regexp.MustCompile(`^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$`)

// Output is a bounded UTF-8 log tail, shared by the deploy API and portal.
type buildView struct {
	FailedStage     string    `json:"failedStage,omitempty"`
	HTTPSUnverified bool      `json:"httpsUnverified,omitempty"`
	Image           string    `json:"image"`
	Name            string    `json:"name"`
	State           string    `json:"state"` // queued, building, deploying, ready or failed
	Output          string    `json:"output"`
	Error           string    `json:"error,omitempty"`
	URL             string    `json:"url,omitempty"`
	At              time.Time `json:"at"`
	UpdatedAt       time.Time `json:"updatedAt"`
	Truncated       bool      `json:"truncated"`
}

type builds struct {
	mu          sync.Mutex
	all         []*buildView
	dir         string
	once        sync.Once
	initErr     error
	lastLogSave time.Time
	uploads     map[string]*uploadReservation
	slot        chan struct{}
}

func newBuilds() *builds {
	return &builds{slot: make(chan struct{}, 1), uploads: map[string]*uploadReservation{}}
}

func (b *builds) path(image string) string {
	return filepath.Join(b.dir, "builds", digest(image)+".json")
}

func (b *builds) initialize(st store) error {
	b.once.Do(func() {
		b.dir = st.dir
		entries, err := os.ReadDir(st.dir)
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		if err != nil {
			b.initErr = err
			return
		}
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasPrefix(entry.Name(), "p0s-context-") {
				if err := os.Remove(filepath.Join(st.dir, entry.Name())); err != nil {
					fmt.Fprintln(os.Stderr, "p0s: remove interrupted upload:", err)
				}
			}
		}
		paths, err := filepath.Glob(filepath.Join(st.dir, "builds", "*.json"))
		if err != nil {
			b.initErr = err
			return
		}
		current, err := st.read()
		if err != nil {
			b.initErr = err
			return
		}
		for _, path := range paths {
			data, err := os.ReadFile(path)
			var v buildView
			if err == nil {
				err = json.Unmarshal(data, &v)
			}
			if err != nil || !appPattern.MatchString(v.Name) || !strings.HasPrefix(v.Image, builtImagePrefix+v.Name+":") || path != b.path(v.Image) {
				fmt.Fprintln(os.Stderr, "p0s: skipping unreadable build history:", path, err)
				continue
			}
			b.all = append(b.all, &v)
			if v.State == "ready" || v.State == "failed" {
				continue
			}
			if a, ok := current.Apps[v.Name]; ok && a.Current.Image == v.Image {
				v.State, v.URL = "ready", current.Config.url(a.Subdomain)
				v.HTTPSUnverified = strings.HasPrefix(v.URL, "https://")
			} else {
				v.FailedStage = v.State
				v.State, v.Error = "failed", "The server restarted before this deployment finished. Deploy again to retry."
			}
			v.UpdatedAt = time.Now().UTC()
			if err := b.saveLocked(&v); err != nil {
				fmt.Fprintln(os.Stderr, "p0s:", err)
			}
		}
		slices.SortFunc(b.all, func(a, b *buildView) int { return a.At.Compare(b.At) })
		b.trimLocked()
	})
	return b.initErr
}

func (b *builds) saveLocked(v *buildView) error {
	if b.dir == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Join(b.dir, "builds"), 0700); err != nil {
		return storageError("save build history", err)
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if err := atomicWrite(b.path(v.Image), data, 0600); err != nil {
		return storageError("save build history", err)
	}
	return nil
}

func (b *builds) trimLocked() {
	for len(b.all) > keptBuilds {
		index := slices.IndexFunc(b.all, func(v *buildView) bool { return v.State == "ready" || v.State == "failed" })
		if index < 0 {
			return
		}
		if b.dir != "" {
			if err := os.Remove(b.path(b.all[index].Image)); err != nil && !errors.Is(err, os.ErrNotExist) {
				fmt.Fprintln(os.Stderr, "p0s: trim build history:", err)
				return
			}
		}
		b.all = slices.Delete(b.all, index, index+1)
	}
}

func (b *builds) hasWork() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.uploads) > 0 || slices.ContainsFunc(b.all, func(v *buildView) bool { return v.State != "ready" && v.State != "failed" })
}

func (b *builds) availableLocked(name string) error {
	active := len(b.uploads)
	if _, ok := b.uploads[name]; ok {
		return fmt.Errorf("%w: %s already has an upload in progress", errBuildBusy, name)
	}
	for _, v := range b.all {
		if v.State != "ready" && v.State != "failed" {
			active++
			if v.Name == name {
				return fmt.Errorf("%w: %s already has a deployment in progress", errBuildBusy, name)
			}
		}
	}
	if active >= pendingBuilds {
		return fmt.Errorf("%w: the build queue is full; try again after a build finishes", errBuildBusy)
	}
	return nil
}

type uploadReservation struct{ bytes int64 }

func (b *builds) reserveUpload(name string, length int64) (*uploadReservation, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.availableLocked(name); err != nil {
		return nil, err
	}
	if length < 0 {
		length = maxBuildContext
	}
	if length > maxBuildContext {
		return nil, errUploadTooLarge
	}
	var disk syscall.Statfs_t
	if err := syscall.Statfs(b.dir, &disk); err != nil {
		return nil, storageError("check upload space", err)
	}
	required := uint64(length) + (256 << 20)
	for _, reserved := range b.uploads {
		required += uint64(reserved.bytes)
	}
	if uint64(disk.Bavail)*uint64(disk.Bsize) < required {
		return nil, storageError("start upload", syscall.ENOSPC)
	}
	reservation := &uploadReservation{bytes: length}
	b.uploads[name] = reservation
	return reservation, nil
}

func (b *builds) releaseUpload(name string, reservation *uploadReservation) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.uploads[name] == reservation {
		delete(b.uploads, name)
	}
}

var errUploadTooLarge = errors.New("the project is larger than 2 GiB")

func (b *builds) add(v *buildView) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	// An admitted upload hands its reservation to this durable queued record.
	reserved, hadReservation := b.uploads[v.Name]
	delete(b.uploads, v.Name)
	if err := b.availableLocked(v.Name); err != nil {
		if hadReservation {
			b.uploads[v.Name] = reserved
		}
		return err
	}
	if err := b.saveLocked(v); err != nil {
		return err
	}
	b.all = append(b.all, v)
	b.trimLocked()
	return nil
}

func (b *builds) update(v *buildView, change func(*buildView)) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	change(v)
	v.UpdatedAt = time.Now().UTC()
	return b.saveLocked(v)
}

func (b *builds) list(name string) []buildView {
	b.mu.Lock()
	defer b.mu.Unlock()
	result := []buildView{}
	for i := len(b.all) - 1; i >= 0; i-- {
		if name == "" || b.all[i].Name == name {
			summary := *b.all[i]
			summary.Output = ""
			result = append(result, summary)
		}
	}
	return result
}

var errBuildBusy = errors.New("deployment busy")

type buildLogKey struct{}
type buildLogWriter struct {
	builds *builds
	view   *buildView
	cancel context.CancelCauseFunc
}

func (w buildLogWriter) Write(p []byte) (int, error) {
	b := w.builds
	b.mu.Lock()
	defer b.mu.Unlock()
	tail := tailBuffer{limit: buildOutputTail, data: []byte(w.view.Output), truncated: w.view.Truncated}
	tail.Write(p)
	w.view.Output, w.view.Truncated = string(tail.data), tail.truncated
	w.view.UpdatedAt = time.Now().UTC()
	// Keep disk writes bounded even for very noisy builds. Every state change flushes too.
	if time.Since(b.lastLogSave) >= time.Second {
		if err := b.saveLocked(w.view); err != nil {
			w.cancel(err)
			return 0, err
		}
		b.lastLogSave = time.Now()
	}
	return len(p), nil
}

type diskSpaceError struct {
	operation string
	cause     error
}

func (e *diskSpaceError) Error() string {
	return e.operation + ": the server is out of disk space; free space and deploy again"
}
func (e *diskSpaceError) Unwrap() error { return e.cause }

func storageError(operation string, err error) error {
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) {
		return &diskSpaceError{operation: operation, cause: err}
	}
	return fmt.Errorf("%s: %w", operation, err)
}

func (b *builds) find(image string) (buildView, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, v := range b.all {
		if v.Image == image {
			snapshot := *v
			snapshot.Output = strings.ToValidUTF8(snapshot.Output, "�")
			return snapshot, true
		}
	}
	return buildView{}, false
}

// Runs `bin args...` with `input` as stdin, keeping the end of the output.
func runWithInput(ctx context.Context, input io.Reader, bin string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.WaitDelay = 2 * time.Second
	cmd.Stdin = input
	out := tailBuffer{limit: buildOutputTail}
	var output io.Writer = &out
	if live, ok := ctx.Value(buildLogKey{}).(io.Writer); ok {
		output = io.MultiWriter(&out, live)
	}
	cmd.Stdout, cmd.Stderr = output, output
	err := cmd.Run()
	return out.data, err
}

func isBuiltImage(image string) bool { return strings.HasPrefix(image, builtImagePrefix) }

func builtImageFor(name string, at time.Time) string {
	return fmt.Sprintf("%s%s:%d", builtImagePrefix, name, at.UnixNano())
}

// Images of builds not yet finished, which pruning must leave for them to deploy.
func (b *builds) unfinished(name string) []string {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	var images []string
	for _, v := range b.all {
		if v.Name == name && v.State != "ready" && v.State != "failed" {
			images = append(images, v.Image)
		}
	}
	return images
}

// An upload only replaces an app that uploads made, never one deployed from a registry image,
// so a project that happens to share its name cannot take that app over.
func uploadMayReplace(st *state, name string, storage []string) error {
	a, ok := st.Apps[name]
	if !ok {
		return st.available(name, name)
	}
	if !isBuiltImage(a.Current.Image) {
		return fmt.Errorf("%s already runs %s on this server; deploy under another app name", name, a.Current.Image)
	}
	// Storage is a first-deploy option. Retries may repeat it, but a source upload
	// must never hide existing files or detach an app's volumes.
	if storage != nil && !slices.Equal(a.Storage, storage) {
		return fmt.Errorf("%s already exists with different storage folders. Omit storage to keep them or change them in the p0server panel", name)
	}
	return nil
}

func validDockerfile(path string) bool {
	return dockerfilePattern.MatchString(path) && !slices.Contains(strings.Split(path, "/"), "..")
}

// X-Deploy-Env carries the app's variables as base64 JSON, since the body is the build context.
// Not X-P0s-*: Caddy strips those on the way in, so apps cannot forge sign-in headers.
func envHeader(r *http.Request) (map[string]string, error) {
	raw := r.Header.Get("X-Deploy-Env")
	if raw == "" {
		return nil, nil
	}
	data, err := base64.StdEncoding.DecodeString(raw)
	var env map[string]string
	if err != nil || json.Unmarshal(data, &env) != nil {
		return nil, errors.New("X-Deploy-Env must be base64 JSON")
	}
	return env, nil
}

// A distinct endpoint prevents older servers from ignoring the header and
// deploying an app that expects persistent storage without its volumes.
const storageBuildRoute = "POST " + buildPath + "/with-storage"

func storageHeader(r *http.Request) ([]string, error) {
	headers := r.Header.Values("X-Deploy-Storage")
	if r.Pattern != storageBuildRoute {
		if len(headers) != 0 {
			return nil, errors.New("X-Deploy-Storage requires the /with-storage endpoint")
		}
		return nil, nil
	}
	if len(headers) != 1 {
		return nil, errors.New("expected one X-Deploy-Storage header")
	}
	data, err := base64.StdEncoding.DecodeString(headers[0])
	var paths []string
	if err != nil || json.Unmarshal(data, &paths) != nil || len(paths) == 0 {
		return nil, errors.New("X-Deploy-Storage must be a non-empty array of folder paths encoded as base64 JSON")
	}
	return paths, nil
}

// POST /api/deploy/docker/builds?name=web&dockerfile=Dockerfile&database=main with a tar (or tar.gz) build
// context as the body starts a build that deploys the app when it succeeds. GET with ?image=
// reports on it. The portal has a read-only mirror; only API tokens can upload projects.
func (s service) registerBuild(mux *http.ServeMux) {
	tokenOnly := func(w http.ResponseWriter, r *http.Request) bool {
		valid, cookie := false, false
		st, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", err)
			return false
		}
		valid, cookie = authorized(r, &st)
		if !valid || cookie {
			apiError(w, 401, "failed", errors.New("an API token is required"))
			return false
		}
		return true
	}
	readBuilds := func(r *http.Request) (any, error) {
		if image := r.URL.Query().Get("image"); image != "" {
			if v, ok := s.builds.find(image); ok {
				return v, nil
			}
			return nil, errMissing
		}
		return s.builds.list(r.URL.Query().Get("name")), nil
	}
	s.portalRoute(mux, "GET /api/portal/builds", func(_ context.Context, _ http.ResponseWriter, r *http.Request, _ state) (any, error) {
		return readBuilds(r)
	})
	mux.HandleFunc("GET "+buildPath, func(w http.ResponseWriter, r *http.Request) {
		if !tokenOnly(w, r) {
			return
		}
		v, err := readBuilds(r)
		if err != nil {
			apiError(w, 404, "not-found", errors.New("build not found"))
			return
		}
		respond(w, 200, v)
	})
	uploadBuild := func(w http.ResponseWriter, r *http.Request) {
		if !tokenOnly(w, r) {
			return
		}
		name, dockerfile := r.URL.Query().Get("name"), r.URL.Query().Get("dockerfile")
		if dockerfile == "" {
			dockerfile = "Dockerfile"
		}
		storage, err := storageHeader(r)
		if err != nil {
			apiError(w, 400, "invalid", err)
			return
		}
		env, err := envHeader(r)
		if err == nil && (!appPattern.MatchString(name) || !validDockerfile(dockerfile)) {
			err = errors.New("invalid app name or Dockerfile path")
		}
		if err == nil {
			err = deployInput{Name: name, Source: source{Kind: "image", Image: builtImagePrefix + name}, Env: env, Storage: storage}.validate()
		}
		var database *string
		if query := r.URL.Query(); query.Has("database") {
			value := query.Get("database")
			database = &value
		}
		if err != nil {
			apiError(w, 400, "invalid", err)
			return
		}

		existing, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", err)
			return
		}
		if err := uploadMayReplace(&existing, name, storage); err != nil {
			apiError(w, 409, "invalid", err)
			return
		}
		// Checked again when the build deploys. Here it saves a build that could not.
		planned := existing.Apps[name]
		if database != nil {
			planned.Database = *database
		}
		if env != nil {
			planned.Current.Env = env
		}
		if err := existing.mayLink(name, planned.Database, planned.Current.Env); err != nil {
			apiError(w, 400, "invalid", err)
			return
		}
		reservation, err := s.builds.reserveUpload(name, r.ContentLength)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) {
				status = http.StatusInsufficientStorage
			}
			if errors.Is(err, errBuildBusy) {
				status = http.StatusConflict
			}
			if errors.Is(err, errUploadTooLarge) {
				status = http.StatusRequestEntityTooLarge
			}
			apiError(w, status, "failed", err)
			return
		}
		defer s.builds.releaseUpload(name, reservation)
		// The server-wide limits are sized for small JSON requests, not an upload.
		// The write deadline too: the server's runs from the request start and would drop the reply.
		uploadWindow := http.NewResponseController(w)
		_ = uploadWindow.SetReadDeadline(time.Now().Add(10 * time.Minute))
		_ = uploadWindow.SetWriteDeadline(time.Now().Add(11 * time.Minute))
		upload, err := os.CreateTemp(s.store.dir, "p0s-context-*")
		if err != nil {
			apiError(w, 500, "failed", storageError("start upload", err))
			return
		}
		_, err = io.Copy(upload, http.MaxBytesReader(w, r.Body, maxBuildContext))
		if closeErr := upload.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			os.Remove(upload.Name())
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				apiError(w, 413, "invalid", errors.New("the project is larger than 2 GiB"))
			} else {
				apiError(w, 400, "failed", storageError("upload failed", err))
			}
			return
		}
		// Checked once the upload is in, so the client is reading and sees the answer.
		st, err := s.store.read()
		if err != nil {
			os.Remove(upload.Name())
			apiError(w, 500, "failed", err)
			return
		}
		if err := uploadMayReplace(&st, name, storage); err != nil {
			os.Remove(upload.Name())
			apiError(w, 409, "invalid", err)
			return
		}
		now := time.Now().UTC()
		v := &buildView{Image: builtImageFor(name, now), Name: name, State: "queued", At: now, UpdatedAt: now}
		started := *v
		if err := s.builds.add(v); err != nil {
			os.Remove(upload.Name())
			status := 500
			if errors.Is(err, errBuildBusy) {
				status = 409
			}
			apiError(w, status, "failed", err)
			return
		}
		go s.runBuild(v, upload.Name(), dockerfile, env, storage, database)
		respond(w, 202, started)
	}
	mux.HandleFunc("POST "+buildPath, uploadBuild)
	mux.HandleFunc(storageBuildRoute, uploadBuild)
}

func (s service) runBuild(v *buildView, contextFile, dockerfile string, env map[string]string, storage []string, database *string) {
	defer os.Remove(contextFile)
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := s.store.access(func(st *state) error { s.pruneKept(cleanup, st, v.Name); return nil }); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: clean build images:", err)
		}
	}()
	fail := func(message string, output []byte) {
		err := s.builds.update(v, func(v *buildView) {
			v.FailedStage = v.State
			v.State, v.Error = "failed", message
			if output != nil {
				setBuildOutput(v, output)
			}
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "p0s:", err)
		}
	}
	s.builds.slot <- struct{}{}
	defer func() { <-s.builds.slot }()
	if err := s.builds.update(v, func(v *buildView) { v.State = "building" }); err != nil {
		fail(err.Error(), nil)
		return
	}
	ctx, timeout := context.WithTimeout(context.Background(), buildTimeout)
	defer timeout()
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	ctx = context.WithValue(ctx, buildLogKey{}, buildLogWriter{s.builds, v, cancel})
	input, err := os.Open(contextFile)
	if err != nil {
		fail(err.Error(), nil)
		return
	}
	out, err := s.docker.build(ctx, input, "docker", "build", "--progress=plain", "--tag", v.Image, "--file", dockerfile, "--label", labelPrefix+"built="+v.Name, "--label", labelPrefix+"owner="+deploymentOwner(s.store.dir), "-")
	input.Close()
	if err != nil {
		message := "The project could not be built. Check the build output below, fix the error and deploy again."
		if bytes.Contains(out, []byte("unknown flag: --progress")) || bytes.Contains(out, []byte("buildx component is missing")) {
			message = "This server cannot build projects because Docker's buildx plugin is missing. On the server, run: sudo apt-get install docker-buildx (docker-buildx-plugin if Docker came from Docker's own repository). Then deploy again."
		}
		if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.DeadlineExceeded) {
			message = cause.Error()
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = "The build exceeded the 30-minute limit. Check the build output and try again."
		}
		fail(message, out)
		return
	}
	if err := s.builds.update(v, func(v *buildView) { v.State = "deploying"; setBuildOutput(v, out) }); err != nil {
		fail(err.Error(), out)
		return
	}
	url := ""
	err = s.store.access(func(st *state) error {
		// During the build the panel may have deployed an image or changed storage.
		if err := uploadMayReplace(st, v.Name, storage); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		if err := s.deploy(ctx, st, deployInput{Name: v.Name, Source: source{Kind: "image", Image: v.Image}, Env: env, Storage: storage, Database: database}); err != nil {
			return err
		}
		url = st.Config.url(st.Apps[v.Name].Subdomain)
		return nil
	})
	if err != nil {
		_, _ = s.docker.call(context.Background(), "image", "rm", "--", v.Image)
		var startup *startupError
		if errors.As(err, &startup) && startup.output != "" {
			_ = s.builds.update(v, func(v *buildView) { setBuildOutput(v, []byte(v.Output+"\nStartup logs:\n"+startup.output)) })
		}
		fail("Deploy failed: "+err.Error(), nil)
		return
	}
	// The deployment is already committed. A certificate delay must not invite a duplicate deploy.
	unverified := s.awaitHTTPS != nil && !s.awaitHTTPS(url)
	if err := s.builds.update(v, func(v *buildView) { v.State, v.URL, v.HTTPSUnverified = "ready", url, unverified }); err != nil {
		fmt.Fprintln(os.Stderr, "p0s:", err)
	}
}

func setBuildOutput(v *buildView, output []byte) {
	tail := tailBuffer{limit: buildOutputTail}
	tail.Write(output)
	v.Output = strings.ToValidUTF8(string(tail.data), "�")
	v.Truncated = v.Truncated || tail.truncated
}

// Waits up to 90 seconds for https://host to answer through this machine's Caddy with a valid
// certificate. Accept sign-in redirects and client errors, but retry server errors.
func awaitHTTPS(url string) bool {
	host, ok := strings.CutPrefix(url, "https://")
	if !ok {
		return true
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, "127.0.0.1:443")
			},
			TLSClientConfig: &tls.Config{ServerName: host},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	return verifyHTTPS(ctx, client, url)
}

func verifyHTTPS(ctx context.Context, client *http.Client, url string) bool {
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return false
		}
		if response, err := client.Do(req); err == nil {
			response.Body.Close()
			if response.StatusCode < 500 {
				return true
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(2 * time.Second):
		}
	}
}

// Removes an app's built images except the ones its current and previous revisions use.
func (s service) pruneBuilds(ctx context.Context, name string, keep ...string) {
	out, err := s.docker.call(ctx, "image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "label="+labelPrefix+"owner="+deploymentOwner(s.store.dir), builtImagePrefix+name)
	if err != nil {
		return
	}
	keep = append(keep, s.builds.unfinished(name)...)
	for _, image := range strings.Fields(string(out)) {
		if isBuiltImage(image) && !slices.Contains(keep, image) {
			_, _ = s.docker.call(ctx, "image", "rm", "--", image)
		}
	}
}

// The serve lock excludes another daemon while startup removes abandoned deploy artifacts.
func (s service) recoverDeployments(ctx context.Context, st *state) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := s.builds.initialize(s.store); err != nil {
		return err
	}
	entries, err := os.ReadDir(s.store.dir)
	if err != nil {
		return err
	}
	markers := map[string]string{}
	for _, entry := range entries {
		if id, ok := strings.CutPrefix(entry.Name(), "candidate-"); ok && containerIDPattern.MatchString(id) && entry.Type().IsRegular() {
			markers[id] = filepath.Join(s.store.dir, entry.Name())
		}
		if !entry.IsDir() && (strings.HasPrefix(entry.Name(), "p0s-context-") || strings.HasPrefix(entry.Name(), ".env-") || strings.HasPrefix(entry.Name(), ".p0server-")) {
			if err := os.Remove(filepath.Join(s.store.dir, entry.Name())); err != nil {
				fmt.Fprintln(os.Stderr, "p0s: remove abandoned deploy file:", err)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(s.store.dir, "state.json")); err != nil {
		return err
	}
	if len(st.Apps) == 0 && len(markers) == 0 {
		return nil
	}
	owner := deploymentOwner(s.store.dir)
	knownApps := map[string]bool{}
	for name, a := range st.Apps {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, err := s.docker.inspect(ctx, name, a.ID); err == nil {
			knownApps[name] = true
		} else {
			fmt.Fprintln(os.Stderr, "p0s: skip cleanup for unverified app", name, err)
		}
	}
	output, err := s.docker.call(ctx, "ps", "--all", "--no-trunc", "--quiet", "--filter", "label="+labelPrefix+"owner="+owner)
	if err != nil {
		return err
	}
	keepContainers := map[string]bool{}
	keepImages := map[string]bool{}
	for _, a := range st.Apps {
		keepContainers[a.ID] = true
		keepImages[a.Current.Image] = true
		if a.Previous != nil {
			keepImages[a.Previous.Image] = true
		}
	}
	// Startup has already restored committed routes under the exclusive serve lock.
	for _, id := range strings.Fields(string(output)) {
		marker := markers[id]
		delete(markers, id)
		if keepContainers[id] && marker != "" {
			os.Remove(marker)
		}
		if keepContainers[id] || !containerIDPattern.MatchString(id) {
			continue
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		c, err := s.docker.find(ctx, id)
		if err != nil {
			fmt.Fprintln(os.Stderr, "p0s: inspect abandoned container:", err)
			continue
		}
		name := c.Config.Labels[labelPrefix+"app"]
		if c.ID != id || c.Config.Labels[labelPrefix+"owner"] != owner || !appPattern.MatchString(name) {
			continue
		}
		current, exists := st.Apps[name]
		if exists && !knownApps[name] {
			continue
		}
		if marker != "" {
			data, err := os.ReadFile(marker)
			if err != nil || strings.TrimSuffix(string(data), markerRestart) != name+"\n"+current.ID {
				continue
			}
		} else {
			if !exists {
				continue
			}
			at, err := time.Parse(time.RFC3339Nano, c.Config.Labels[labelPrefix+"at"])
			if err != nil || !at.Before(st.Apps[name].Current.At) {
				fmt.Fprintln(os.Stderr, "p0s: retained possible uncommitted deployment for", name, id, "— verify live routes before manual cleanup")
				continue
			}
		}
		// Preserve anonymous volumes when recovering an orphan, rather than explicitly removing an app.
		if _, err := s.docker.call(ctx, "rm", "--force", "--", id); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: remove abandoned container:", err)
		} else if marker != "" {
			markers[id] = marker
		}
	}
	for _, marker := range markers {
		if err := s.resumeStopped(ctx, st, marker); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: finish interrupted deployment:", err)
		}
	}
	images, err := s.docker.call(ctx, "image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "label="+labelPrefix+"owner="+owner)
	if err != nil {
		return err
	}
	for _, image := range strings.Fields(string(images)) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		name, _, _ := strings.Cut(strings.TrimPrefix(image, builtImagePrefix), ":")
		if isBuiltImage(image) && !keepImages[image] && knownApps[name] {
			if _, err := s.docker.call(ctx, "image", "rm", "--", image); err != nil {
				fmt.Fprintln(os.Stderr, "p0s: remove abandoned image:", err)
			}
		}
	}
	return nil
}
