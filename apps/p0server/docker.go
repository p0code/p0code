package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type command func(context.Context, string, ...string) ([]byte, error)

type tailBuffer struct {
	data      []byte
	limit     int
	truncated bool
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if n >= b.limit {
		b.truncated = b.truncated || len(b.data)+n > b.limit
		b.data = append(b.data[:0], p[n-b.limit:]...)
	} else {
		if excess := len(b.data) + n - b.limit; excess > 0 {
			b.truncated = true
			copy(b.data, b.data[excess:])
			b.data = b.data[:len(b.data)-excess]
		}
		b.data = append(b.data, p...)
	}
	return n, nil
}

func run(ctx context.Context, bin string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.WaitDelay = 2 * time.Second
	out, diagnostics := tailBuffer{limit: 2 << 20}, tailBuffer{limit: 64 << 10}
	cmd.Stdout, cmd.Stderr = &out, &diagnostics
	if bin == "docker" && args[0] == "logs" {
		cmd.Stderr = &out
	}
	// A successful command may still warn, and callers parse the result as an ID or JSON.
	if err := cmd.Run(); err != nil {
		return append(out.data, diagnostics.data...), err
	}
	return out.data, nil
}

type docker struct {
	run        command
	copyFolder func(context.Context, string, string, string) error
	// Runs a command with stdin, for uploaded projects and database setup.
	build func(context.Context, io.Reader, string, ...string) ([]byte, error)
}

type container struct {
	Mounts       []struct{ Destination string }
	ID           string
	RestartCount int
	State        struct {
		OOMKilled bool
		Status    string
		ExitCode  int
		Error     string
		Health    *struct {
			Status string
			Log    []struct {
				ExitCode int
				Output   string
				End      string
			}
		}
	}
	Config     struct{ Labels map[string]string }
	HostConfig struct {
		PortBindings map[string][]struct{ HostPort string }
	}
	NetworkSettings struct {
		Ports map[string][]struct{ HostIP, HostPort string }
	}
}

func (c container) port(port int) int {
	for _, b := range c.NetworkSettings.Ports[fmt.Sprintf("%d/tcp", port)] {
		if b.HostIP == "127.0.0.1" {
			n, _ := strconv.Atoi(b.HostPort)
			if n > 0 && n <= 65535 {
				return n
			}
		}
	}
	return 0
}

const labelPrefix = "dev.p0code.deploy."

func (d docker) call(ctx context.Context, args ...string) ([]byte, error) {
	out, err := d.run(ctx, "docker", args...)
	if err != nil {
		if ctx.Err() != nil {
			return out, fmt.Errorf("Docker %s did not finish: %w", args[0], ctx.Err())
		}
		message := strings.ToLower(string(out))
		entrypointFailure := strings.Contains(message, "exec:") || strings.Contains(message, "exec ") || strings.Contains(message, "executable file")
		switch {
		case strings.Contains(message, "no such container"):
			return out, errNoContainer
		case strings.Contains(message, "no space left"), strings.Contains(message, "disk quota exceeded"):
			return out, errors.New("Docker ran out of disk space. Free space on the server and deploy again.")
		case strings.Contains(message, "cannot connect"), strings.Contains(message, "is the docker daemon running"):
			return out, errors.New("Docker is unavailable. Check that the Docker service is running on the server.")
		case strings.Contains(message, "port is already allocated"), strings.Contains(message, "address already in use"):
			return out, errors.New("The requested host port is already in use. Choose another host port or let Docker assign one.")
		case strings.Contains(message, "pull access denied"), strings.Contains(message, "unauthorized"), strings.Contains(message, "manifest unknown"), strings.Contains(message, "no such image"):
			return out, errors.New("Docker could not find or access the image. Check its name and tag and the server's registry login.")
		case strings.Contains(message, "permission denied") && !entrypointFailure:
			return out, errors.New("Docker denied access. Check the p0server user's permission to use Docker.")
		case args[0] == "start":
			summary := "Docker could not start the app. Check Docker and the startup diagnostics."
			if entrypointFailure {
				summary = "The app could not start. Check that its Dockerfile CMD or ENTRYPOINT exists and is executable."
			}
			tail := tailBuffer{limit: buildOutputTail}
			tail.Write(out)
			return out, &startupError{message: summary, output: string(tail.data)}
		}
		return out, fmt.Errorf("Docker could not %s the app. Check the server's Docker service and logs.", args[0])
	}
	return out, nil
}

func (d docker) inspect(ctx context.Context, name, id string) (container, error) {
	out, err := d.call(ctx, "container", "inspect", "--", id)
	var all []container
	if err != nil {
		return container{}, err
	}
	if json.Unmarshal(out, &all) != nil || len(all) != 1 {
		return container{}, errors.New("invalid Docker inspect response")
	}
	c := all[0]
	if c.Config.Labels[labelPrefix+"app"] != name || c.ID != id {
		return container{}, errors.New("container ownership mismatch")
	}
	return c, nil
}

func (d docker) image(ctx context.Context, r *revision) error {
	if !isBuiltImage(r.Image) {
		if _, err := d.call(ctx, "pull", "--quiet", "--", r.Image); err != nil {
			return err
		}
	}
	return d.inspectImage(ctx, r.Image, r)
}

func (d docker) inspectImage(ctx context.Context, image string, r *revision) error {
	if r.PortAutomatic {
		r.Port = 0
	}
	out, err := d.call(ctx, "image", "inspect", "--", image)
	if err != nil {
		return err
	}
	var images []struct {
		ID     string
		Config struct {
			ExposedPorts map[string]json.RawMessage
			Env          []string
		}
	}
	if json.Unmarshal(out, &images) != nil || len(images) != 1 || !imageIDPattern.MatchString(images[0].ID) {
		return errors.New("invalid Docker image inspect response")
	}
	r.ImageID = images[0].ID
	if !r.PortAutomatic && r.Port == 0 {
		return nil
	}
	if r.Port == 0 {
		raw, specified := r.Env["PORT"]
		if !specified {
			for _, env := range images[0].Config.Env {
				if value, ok := strings.CutPrefix(env, "PORT="); ok {
					raw = value
				}
			}
		}
		if raw != "" {
			port, err := strconv.Atoi(raw)
			if err != nil || port < 1 || port > 65535 {
				return errors.New("PORT must be a number between 1 and 65535, or set the app's port explicitly.")
			}
			r.Port = port
		}
	}
	if r.Port == 0 {
		var ports []int
		for key := range images[0].Config.ExposedPorts {
			value, protocol, _ := strings.Cut(key, "/")
			n, _ := strconv.Atoi(value)
			if protocol == "tcp" && n > 0 && n <= 65535 {
				ports = append(ports, n)
			}
		}
		slices.Sort(ports)
		if len(ports) > 0 {
			r.Port = ports[0]
		}
	}
	if r.Port == 0 && r.PortAutomatic {
		return errors.New("The image does not declare an HTTP port. Add EXPOSE to the Dockerfile, set PORT, or provide the app's listening port when deploying.")
	}
	return nil
}

// Below Linux's default ephemeral range, so neither Docker nor an outgoing connection takes one.
const firstAppPort, lastAppPort = 20000, 29999

// Held from choosing a port until Docker lists the container that claims it.
var portMu sync.Mutex

// Host ports of every container on the server, running or not.
func (d docker) claimedPorts(ctx context.Context) (map[int]bool, error) {
	out, err := d.call(ctx, "ps", "--all", "--no-trunc", "--quiet")
	if err != nil {
		return nil, err
	}
	claimed := map[int]bool{}
	for _, id := range strings.Fields(string(out)) {
		out, err := d.call(ctx, "container", "inspect", "--", id)
		if errors.Is(err, errNoContainer) {
			continue
		}
		if err != nil {
			return nil, err
		}
		var all []container
		if json.Unmarshal(out, &all) != nil || len(all) != 1 {
			return nil, errors.New("invalid Docker inspect response")
		}
		for _, bindings := range all[0].HostConfig.PortBindings {
			for _, b := range bindings {
				port, _ := strconv.Atoi(b.HostPort)
				claimed[port] = true
			}
		}
	}
	return claimed, nil
}

// Docker gives a container with no explicit host port a new one on every start, which could
// point another app's route at it after a reboot. Stopped containers keep their claim.
func (d docker) freePort(ctx context.Context, reserved map[int]bool) (int, error) {
	claimed, err := d.claimedPorts(ctx)
	if err != nil {
		return 0, err
	}
	for port, taken := range reserved {
		claimed[port] = claimed[port] || taken
	}
	const count = lastAppPort - firstAppPort + 1
	start := rand.IntN(count)
	for i := range count {
		port := firstAppPort + (start+i)%count
		if claimed[port] {
			continue
		}
		if l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			l.Close()
			return port, nil
		}
	}
	return 0, errors.New("No free host port is left for apps. Remove unused containers and deploy again.")
}

// Keeps values out of Docker's arguments, which every local user can read. The caller removes it.
func writeEnvFile(dir string, lines []string) (string, error) {
	f, err := os.CreateTemp(dir, ".env-*")
	if err != nil {
		return "", err
	}
	_, err = f.WriteString(strings.Join(lines, "\n") + "\n")
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func (d docker) create(ctx context.Context, dir, name string, a app, reserved map[int]bool) (string, error) {
	r := a.Current
	args := []string{"create", "--name", "p0code-" + name + "-" + secret()[:12], "--restart", "unless-stopped", "--security-opt", "no-new-privileges", "--pids-limit", "1024", "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3"}
	previous := ""
	if a.Previous != nil {
		previous = a.Previous.ImageID
	}
	values := map[string]string{}
	maps.Copy(values, r.Env)
	if a.link.url != "" {
		values[databaseVariable] = a.link.url
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, label := range []string{"owner=" + deploymentOwner(dir), "app=" + name, "source=image", "ref=" + r.Image, "previous=" + previous, "env=" + strings.Join(keys, ","), "at=" + r.At.Format(time.RFC3339Nano)} {
		args = append(args, "--label", labelPrefix+label)
	}
	if len(keys) > 0 {
		var lines []string
		for _, key := range keys {
			lines = append(lines, key+"="+values[key])
		}
		file, err := writeEnvFile(dir, lines)
		if err != nil {
			return "", err
		}
		defer os.Remove(file)
		args = append(args, "--env-file", file)
	}
	if r.Port != 0 {
		host := r.HostPort
		if host == 0 {
			portMu.Lock()
			defer portMu.Unlock()
			var err error
			if host, err = d.freePort(ctx, reserved); err != nil {
				return "", err
			}
		}
		args = append(args, "--publish", fmt.Sprintf("127.0.0.1:%d:%d", host, r.Port))
	}
	for _, p := range a.PublicPorts {
		args = append(args, "--publish", fmt.Sprintf("0.0.0.0:%d:%d/tcp", p.Host, p.Container))
	}
	args = append(args, mountArgs(dir, name, a)...)
	out, err := d.call(ctx, append(args, "--", r.ImageID)...)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(out))
	if !containerIDPattern.MatchString(id) {
		return "", errors.New("invalid Docker container ID")
	}
	return id, nil
}

func (d docker) mutate(ctx context.Context, action, id string) error {
	args := []string{action}
	if action == "rm" {
		args = append(args, "--force", "--volumes")
	}
	_, err := d.call(ctx, append(args, "--", id)...)
	return err
}

func (d docker) usage(ctx context.Context, c container) any {
	if c.State.Status != "running" {
		return nil
	}
	out, err := d.call(ctx, "stats", "--no-stream", "--format", "{{json .}}", "--", c.ID)
	if err != nil {
		return nil
	}
	var stats struct{ CPUPerc, MemUsage, NetIO, PIDs string }
	if json.Unmarshal(out, &stats) != nil {
		return nil
	}
	used, limit, _ := strings.Cut(stats.MemUsage, "/")
	rx, tx, _ := strings.Cut(stats.NetIO, "/")
	cpu, _ := strconv.ParseFloat(strings.TrimSuffix(stats.CPUPerc, "%"), 64)
	pids, _ := strconv.Atoi(stats.PIDs)
	return map[string]any{"cpuPercent": cpu, "memoryBytes": size(used), "memoryLimitBytes": size(limit), "networkRxBytes": size(rx), "networkTxBytes": size(tx), "pids": pids}
}

func size(raw string) int64 {
	units := map[string]float64{"B": 1, "kB": 1e3, "KB": 1e3, "MB": 1e6, "GB": 1e9, "TB": 1e12, "KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30, "TiB": 1 << 40}
	i := strings.IndexAny(raw, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
	if i < 0 {
		return 0
	}
	n, _ := strconv.ParseFloat(strings.TrimSpace(raw[:i]), 64)
	return int64(n * units[raw[i:]])
}

func deploymentOwner(dir string) string {
	absolute, err := filepath.Abs(dir)
	if err == nil {
		dir = absolute
	}
	return digest(dir)
}

type startupError struct {
	message string
	output  string
}

func (e *startupError) Error() string { return e.message }

func (d docker) startupFailure(ctx context.Context, id, message string) *startupError {
	logs, _ := d.logs(ctx, id, 40)
	return &startupError{message: message, output: strings.Join(logs.Lines, "\n")}
}

// Readiness uses the published loopback port, the same path Caddy will use.
func (d docker) waitReady(ctx context.Context, name, id string, port int) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	var readySince time.Time
	timedOut := func() error {
		logs, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		message := fmt.Sprintf("The new app did not become ready within 60 seconds. Check its Docker HEALTHCHECK and startup logs. Without a HEALTHCHECK, it must answer HTTP on 0.0.0.0:%d; align EXPOSE or the deploy port with its listening port. Traffic was not switched.", port)
		if errors.Is(ctx.Err(), context.Canceled) {
			message = "The deployment was canceled before the new app became ready. Traffic was not switched."
		}
		return d.startupFailure(logs, id, message)
	}
	for {
		c, err := d.inspect(ctx, name, id)
		if err != nil {
			if ctx.Err() != nil {
				return timedOut()
			}
			return err
		}
		if c.State.Status == "exited" || c.State.Status == "dead" || c.State.Status == "restarting" || c.RestartCount > 0 {
			message := "The new app stopped or restarted during startup."
			if c.State.Status == "exited" || c.State.Status == "dead" || c.State.ExitCode != 0 {
				message = fmt.Sprintf("The new app exited during startup (exit code %d).", c.State.ExitCode)
			}
			if c.State.OOMKilled {
				message = "Docker reported an out-of-memory kill during startup."
			}
			return d.startupFailure(ctx, id, message+" Check its startup logs and Dockerfile CMD. Traffic was not switched.")
		}
		healthy := c.State.Status == "running"
		if c.State.Health != nil {
			if c.State.Health.Status == "unhealthy" {
				failure := d.startupFailure(ctx, id, "The new app failed its Docker health check. Check its startup logs and HEALTHCHECK command. Traffic was not switched.")
				if count := len(c.State.Health.Log); count > 0 {
					failure.output += "\nHealth check:\n" + c.State.Health.Log[count-1].Output
				}
				return failure
			}
			healthy = healthy && c.State.Health.Status == "healthy"
		}
		if healthy && port != 0 && c.State.Health == nil {
			hostPort := c.port(port)
			if hostPort == 0 {
				return errors.New("Docker did not publish the app's HTTP port on loopback.")
			}
			request, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/", hostPort), nil)
			response, err := client.Do(request)
			healthy = err == nil && response.StatusCode < 500
			if response != nil {
				response.Body.Close()
			}
		}
		if healthy {
			if readySince.IsZero() {
				readySince = time.Now()
			}
			if time.Since(readySince) >= 2*time.Second {
				return nil
			}
		} else {
			readySince = time.Time{}
		}
		select {
		case <-ctx.Done():
			return timedOut()
		case <-ticker.C:
		}
	}
}
