package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const maxStoragePaths = 10

// No commas or quotes, which would end a field of docker's --mount.
var storagePattern = regexp.MustCompile(`^(/[A-Za-z0-9._-]+)+$`)

func validStorage(paths []string) error {
	if len(paths) > maxStoragePaths {
		return fmt.Errorf("an app can have at most %d storage paths", maxStoragePaths)
	}
	for i, p := range paths {
		if len(p) > 255 || !storagePattern.MatchString(p) || path.Clean(p) != p {
			return fmt.Errorf("invalid storage path %q: enter an absolute folder such as /data, using letters, digits, dots, dashes and underscores", p)
		}
		for _, system := range []string{"/proc", "/sys", "/dev"} {
			if within(p, system) {
				return fmt.Errorf("storage path %s belongs to the system; choose another folder", p)
			}
		}
		for _, other := range paths[:i] {
			if within(p, other) || within(other, p) {
				return fmt.Errorf("storage paths %s and %s overlap", other, p)
			}
		}
	}
	return nil
}

func within(p, parent string) bool {
	return p == parent || strings.HasPrefix(p, parent+"/")
}

// The same app name and path always give the same volume, so removing an app or a path and adding
// it back finds the old files. p0server never deletes these volumes.
func volumeName(dir, name, path string) string {
	return "p0code-" + name + "-" + digest(deploymentOwner(dir) + "\n" + name + "\n" + path)[:12]
}

func mountArgs(dir, name string, a app) []string {
	var args []string
	for _, p := range a.Storage {
		mount := fmt.Sprintf("type=volume,source=%s,target=%s,volume-label=%sowner=%s,volume-label=%sapp=%s", volumeName(dir, name, p), p, labelPrefix, deploymentOwner(dir), labelPrefix, name)
		if m := a.migration; m != nil && m.folder == p {
			mount += ",volume-nocopy,volume-label=" + labelPrefix + "migration=" + m.id
		}
		args = append(args, "--mount", mount)
	}
	return args
}

// Recreates the container from the same image with other storage. Previous stays as it is: the
// image and settings do not change here, so overwriting it would leave nothing to roll back to.
func (s service) setStorage(ctx context.Context, st *state, name string, paths []string) error {
	a, ok := st.Apps[name]
	if !ok {
		return errMissing
	}
	if err := validStorage(paths); err != nil {
		return err
	}
	if err := st.claimApp(name); err != nil {
		return err
	}
	a.Storage = slices.Clone(paths)
	a.Current.At = time.Now().UTC()
	a.label = "storage"
	return s.change(ctx, st, name, "replace", a)
}

// Last line of a candidate marker when the replacement stops a running container first.
const markerRestart = "\nrestart"

// Removes containers that earlier failed deployments of this app left behind, because they may
// still use its storage. Reports whether one of them also left the app's own container stopped.
func (s service) clearCandidates(ctx context.Context, name, current string) (restart bool, err error) {
	markers, err := filepath.Glob(filepath.Join(s.store.dir, "candidate-*"))
	if err != nil {
		return false, err
	}
	for _, marker := range markers {
		data, err := os.ReadFile(marker)
		if err != nil {
			return false, err
		}
		id := strings.TrimPrefix(filepath.Base(marker), "candidate-")
		record, stopped := strings.CutSuffix(string(data), markerRestart)
		app, parent, _ := strings.Cut(record, "\n")
		if app != name || !containerIDPattern.MatchString(id) {
			continue
		}
		if id != current {
			if err := s.docker.mutate(ctx, "rm", id); err != nil && !errors.Is(err, errNoContainer) {
				return false, fmt.Errorf("container %s from an earlier deployment could not be removed and may still use this app's storage: %w", id[:12], err)
			}
			restart = restart || stopped && parent == current
		}
		if err := os.Remove(marker); err != nil {
			return false, err
		}
	}
	return restart, nil
}

// Undoes a replacement that stopped the old container. Both containers use the same volumes, so
// the old one starts only once the new one is gone.
func (s service) restoreStopped(ctx context.Context, st *state, old, created, marker string, restart bool) error {
	// Other changes may have been saved while the new container was starting. Keep them.
	fresh, readErr := s.store.read()
	if readErr == nil {
		fresh.writer = st.writer
		*st = fresh
	}
	if err := s.docker.mutate(ctx, "rm", created); err != nil && !errors.Is(err, errNoContainer) {
		return fmt.Errorf("The new container %s could not be removed. The app stays stopped, because the previous container may use the same storage or public port. Check Docker, then start the app: %w", created[:12], err)
	}
	var err error
	if restart {
		err = s.docker.mutate(ctx, "start", old)
	}
	if err == nil {
		os.Remove(marker)
	}
	if readErr != nil || st.writer != nil && st.writer.unlock == nil {
		return errors.Join(err, readErr) // State cannot be saved now. reconcile restores the route.
	}
	return errors.Join(err, s.apply(ctx, st))
}

// Finishes a marker whose candidate is gone: starts the container that the replacement stopped,
// unless the replacement was committed.
func (s service) resumeStopped(ctx context.Context, st *state, marker string) error {
	data, err := os.ReadFile(marker)
	if err != nil {
		return err
	}
	record, stopped := strings.CutSuffix(string(data), markerRestart)
	name, old, _ := strings.Cut(record, "\n")
	if a, ok := st.Apps[name]; ok && stopped && a.ID == old {
		if err := s.docker.mutate(ctx, "start", old); err != nil && !errors.Is(err, errNoContainer) {
			return err
		}
		if err := s.apply(ctx, st); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: restore routes for", name, err) // reconcile retries
		}
	}
	return os.Remove(marker)
}
