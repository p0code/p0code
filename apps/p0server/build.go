package main

import (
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
	"regexp"
	"slices"
	"strings"
	"sync"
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
)

var dockerfilePattern = regexp.MustCompile(`^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$`)

// A build of an uploaded project, then the deploy of what it built. Kept in memory only: after
// a restart the app itself says whether the image went live.
type buildView struct {
	Image  string    `json:"image"`
	Name   string    `json:"name"`
	State  string    `json:"state"` // queued, building, deploying, ready or failed
	Output string    `json:"output"`
	Error  string    `json:"error,omitempty"`
	URL    string    `json:"url,omitempty"`
	At     time.Time `json:"at"`
}

type builds struct {
	mu   sync.Mutex
	all  []*buildView
	slot chan struct{} // one build at a time, so two never fight over the CPU and memory
}

func newBuilds() *builds { return &builds{slot: make(chan struct{}, 1)} }

func (b *builds) add(v *buildView) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.all = append(b.all, v)
	if len(b.all) > keptBuilds {
		b.all = slices.Clone(b.all[len(b.all)-keptBuilds:])
	}
}

func (b *builds) update(v *buildView, change func(*buildView)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	change(v)
}

func (b *builds) find(image string) (buildView, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, v := range b.all {
		if v.Image == image {
			return *v, true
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
	cmd.Stdout, cmd.Stderr = &out, &out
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
func uploadMayReplace(st *state, name string) error {
	if a, ok := st.Apps[name]; ok && !isBuiltImage(a.Current.Image) {
		return fmt.Errorf("%s already runs %s on this server; deploy under another app name", name, a.Current.Image)
	}
	return nil
}

func validDockerfile(path string) bool {
	return dockerfilePattern.MatchString(path) && !slices.Contains(strings.Split(path, "/"), "..")
}

// The last lines of a build log, which is where Docker says what failed.
func lastLines(output []byte, n int) string {
	lines := strings.Split(strings.TrimRight(string(output), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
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

// POST /api/deploy/docker/builds?name=web&dockerfile=Dockerfile with a tar (or tar.gz) build
// context as the body starts a build that deploys the app when it succeeds. GET with ?image=
// reports on it. Only API tokens may use these: the panel never uploads projects.
func (s service) registerBuild(mux *http.ServeMux) {
	tokenOnly := func(w http.ResponseWriter, r *http.Request) bool {
		valid, cookie := false, false
		if err := s.store.access(func(st *state) error {
			valid, cookie = authorized(r, st)
			return nil
		}); err != nil {
			apiError(w, 500, "failed", err)
			return false
		}
		if !valid || cookie {
			apiError(w, 401, "failed", errors.New("an API token is required"))
			return false
		}
		return true
	}
	mux.HandleFunc("GET "+buildPath, func(w http.ResponseWriter, r *http.Request) {
		if !tokenOnly(w, r) {
			return
		}
		if v, ok := s.builds.find(r.URL.Query().Get("image")); ok {
			respond(w, 200, v)
		} else {
			apiError(w, 404, "not-found", errors.New("build not found"))
		}
	})
	mux.HandleFunc("POST "+buildPath, func(w http.ResponseWriter, r *http.Request) {
		if !tokenOnly(w, r) {
			return
		}
		name, dockerfile := r.URL.Query().Get("name"), r.URL.Query().Get("dockerfile")
		if dockerfile == "" {
			dockerfile = "Dockerfile"
		}
		env, err := envHeader(r)
		if err == nil && (!appPattern.MatchString(name) || !validDockerfile(dockerfile)) {
			err = errors.New("invalid app name or Dockerfile path")
		}
		if err == nil {
			err = deployInput{Name: name, Source: source{Kind: "image", Image: builtImagePrefix + name}, Env: env}.validate()
		}
		if err != nil {
			apiError(w, 400, "invalid", err)
			return
		}
		// The server-wide limits are sized for small JSON requests, not an upload.
		// The write deadline too: the server's runs from the request start and would drop the reply.
		uploadWindow := http.NewResponseController(w)
		_ = uploadWindow.SetReadDeadline(time.Now().Add(10 * time.Minute))
		_ = uploadWindow.SetWriteDeadline(time.Now().Add(11 * time.Minute))
		upload, err := os.CreateTemp("", "p0s-context-*")
		if err != nil {
			apiError(w, 500, "failed", err)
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
				apiError(w, 400, "failed", fmt.Errorf("upload failed: %w", err))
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
		if err := uploadMayReplace(&st, name); err != nil {
			os.Remove(upload.Name())
			apiError(w, 409, "invalid", err)
			return
		}
		now := time.Now().UTC()
		v := &buildView{Image: builtImageFor(name, now), Name: name, State: "queued", At: now}
		started := *v
		s.builds.add(v)
		go s.runBuild(v, upload.Name(), dockerfile, env)
		respond(w, 202, started)
	})
}

func (s service) runBuild(v *buildView, contextFile, dockerfile string, env map[string]string) {
	defer os.Remove(contextFile)
	fail := func(message string, output []byte) {
		s.builds.update(v, func(v *buildView) {
			v.State, v.Error = "failed", message
			if output != nil {
				v.Output = lastLines(output, 200)
			}
		})
	}
	s.builds.slot <- struct{}{}
	defer func() { <-s.builds.slot }()
	s.builds.update(v, func(v *buildView) { v.State = "building" })
	ctx, cancel := context.WithTimeout(context.Background(), buildTimeout)
	defer cancel()
	input, err := os.Open(contextFile)
	if err != nil {
		fail(err.Error(), nil)
		return
	}
	out, err := s.docker.build(ctx, input, "docker", "build", "--tag", v.Image, "--file", dockerfile, "--label", labelPrefix+"built="+v.Name, "-")
	input.Close()
	if err != nil {
		fail("docker build failed:\n"+lastLines(out, 40), out)
		return
	}
	s.builds.update(v, func(v *buildView) { v.State, v.Output = "deploying", lastLines(out, 200) })
	url := ""
	err = s.store.access(func(st *state) error {
		// Again here: the panel may have deployed an image under this name during the build.
		if err := uploadMayReplace(st, v.Name); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		if err := s.deploy(ctx, st, deployInput{Name: v.Name, Source: source{Kind: "image", Image: v.Image}, Env: env}); err != nil {
			return err
		}
		url = st.Config.url(st.Apps[v.Name].Subdomain)
		return nil
	})
	if err != nil {
		_, _ = s.docker.call(context.Background(), "image", "rm", "--", v.Image)
		fail("deploy failed: "+err.Error(), nil)
		return
	}
	// Caddy fetches a certificate for a new address on first use; ready means the link works.
	if s.awaitHTTPS != nil {
		s.awaitHTTPS(url)
	}
	s.builds.update(v, func(v *buildView) { v.State, v.URL = "ready", url })
}

// Waits up to 90 seconds for https://host to answer through this machine's Caddy with a valid
// certificate. Any HTTP answer counts, including a sign-in redirect.
func awaitHTTPS(url string) {
	host, ok := strings.CutPrefix(url, "https://")
	if !ok {
		return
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
	for deadline := time.Now().Add(90 * time.Second); time.Now().Before(deadline); time.Sleep(2 * time.Second) {
		if response, err := client.Get(url); err == nil {
			response.Body.Close()
			return
		}
	}
}

// Removes an app's built images except the ones its current and previous revisions use.
func (s service) pruneBuilds(ctx context.Context, name string, keep ...string) {
	out, err := s.docker.call(ctx, "image", "ls", "--format", "{{.Repository}}:{{.Tag}}", builtImagePrefix+name)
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
