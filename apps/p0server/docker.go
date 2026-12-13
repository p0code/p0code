package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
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
	out := tailBuffer{limit: 2 << 20}
	cmd.Stdout, cmd.Stderr = &out, &out
	if bin == "caddy" && args[0] == "adapt" {
		cmd.Stderr = nil
	}
	err := cmd.Run()
	return out.data, err
}

type docker struct {
	run command
	// Runs a command with stdin; only builds of uploaded projects need it.
	build func(context.Context, io.Reader, string, ...string) ([]byte, error)
}

type container struct {
	ID           string
	RestartCount int
	State        struct {
		Status   string
		ExitCode int
		Error    string
		Health   *struct {
			Status string
			Log    []struct {
				ExitCode int
				Output   string
				End      string
			}
		}
	}
	Config          struct{ Labels map[string]string }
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
		return out, fmt.Errorf("docker %s failed", args[0])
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
	out, err := d.call(ctx, "image", "inspect", "--", r.Image)
	if err != nil {
		return err
	}
	var images []struct {
		ID     string
		Config struct{ ExposedPorts map[string]json.RawMessage }
	}
	if json.Unmarshal(out, &images) != nil || len(images) != 1 || !imageIDPattern.MatchString(images[0].ID) {
		return errors.New("invalid Docker image inspect response")
	}
	r.ImageID = images[0].ID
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
	return nil
}

func (d docker) create(ctx context.Context, dir, name string, a app) (string, error) {
	r := a.Current
	args := []string{"create", "--name", "p0code-" + name, "--restart", "unless-stopped", "--security-opt", "no-new-privileges", "--pids-limit", "1024", "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3"}
	previous := ""
	if a.Previous != nil {
		previous = a.Previous.ImageID
	}
	keys := make([]string, 0, len(r.Env))
	for key := range r.Env {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, label := range []string{"app=" + name, "source=image", "ref=" + r.Image, "previous=" + previous, "env=" + strings.Join(keys, ","), "at=" + r.At.Format(time.RFC3339Nano)} {
		args = append(args, "--label", labelPrefix+label)
	}
	if len(keys) > 0 {
		f, err := os.CreateTemp(dir, ".env-*")
		if err != nil {
			return "", err
		}
		defer os.Remove(f.Name())
		var env bytes.Buffer
		for _, key := range keys {
			fmt.Fprintf(&env, "%s=%s\n", key, r.Env[key])
		}
		_, err = f.Write(env.Bytes())
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return "", err
		}
		args = append(args, "--env-file", f.Name())
	}
	if r.Port != 0 {
		host := ""
		if r.HostPort != 0 {
			host = strconv.Itoa(r.HostPort)
		}
		args = append(args, "--publish", fmt.Sprintf("127.0.0.1:%s:%d", host, r.Port))
	}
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
