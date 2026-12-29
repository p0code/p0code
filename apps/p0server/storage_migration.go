package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path"
	"slices"
	"strings"
	"time"
)

// An agent can add one folder, never detach or replace the other mounts.
// A retry after a lost response must not restart the app a second time.
func (s service) addStorage(ctx context.Context, st *state, name, folder string) error {
	a, ok := st.Apps[name]
	if !ok {
		return errMissing
	}
	if slices.Contains(a.Storage, folder) {
		return nil
	}
	a.Storage = append(slices.Clone(a.Storage), folder)
	if err := validStorage(a.Storage); err != nil {
		return err
	}
	if err := st.claimApp(name); err != nil {
		return err
	}
	m := &storageMigration{folder: folder, volume: volumeName(s.store.dir, name, folder), id: secret()}
	a.migration = m
	a.label = "storage"
	a.Current.At = time.Now().UTC()
	err := s.change(ctx, st, name, "replace", a)
	if err != nil && m.fresh {
		// Only discard our own uncommitted copy, after rollback removed the candidate.
		// Docker also refuses to remove a volume that is still mounted.
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if m.checkVolume(cleanup, s.docker) == nil {
			if _, removeErr := s.docker.call(cleanup, "volume", "rm", "--", m.volume); removeErr != nil {
				return errors.Join(err, fmt.Errorf("could not remove the incomplete copy: %w", removeErr))
			}
		}
	}
	return err
}

type storageMigration struct {
	folder, volume, id string
	fresh              bool
}

// Docker only applies volume-label on creation. Refuse an earlier volume even
// if it belongs to this app, since merging two copies can corrupt a database.
func (m *storageMigration) checkVolume(ctx context.Context, d docker) error {
	out, err := d.call(ctx, "volume", "inspect", "--format", `{{index .Labels "`+labelPrefix+`migration"}}`, "--", m.volume)
	if err != nil {
		return fmt.Errorf("check storage volume: %w", err)
	}
	if strings.TrimSpace(string(out)) != m.id {
		return errors.New("A saved volume already exists for this folder. Back up and compare both copies before reattaching it in the panel.")
	}
	m.fresh = true
	return nil
}

// Both containers are stopped. Stream the folder itself to its parent in the
// candidate so Docker restores the directory's UID, GID and mode too. Copying
// only its contents leaves the volume root owned by root. Never unpack on host.
func copyFolder(ctx context.Context, old, created, folder string) (err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	source := exec.CommandContext(ctx, "docker", "cp", "-a", old+":"+folder, "-")
	pipe, err := source.StdoutPipe()
	if err != nil {
		return err
	}
	if err = source.Start(); err != nil {
		return fmt.Errorf("start storage copy: %w", err)
	}
	defer func() {
		if err != nil {
			cancel()
		}
		if readErr := source.Wait(); readErr != nil && err == nil {
			err = fmt.Errorf("could not finish reading %s from the old container: %w", folder, readErr)
		}
	}()
	var header bytes.Buffer
	first, err := tar.NewReader(io.TeeReader(io.LimitReader(pipe, 1<<20), &header)).Next()
	if err != nil || first.Typeflag != tar.TypeDir || strings.TrimSuffix(first.Name, "/") != path.Base(folder) {
		return errors.New("Cannot read this folder. Check it exists inside the app and is a directory, not a file or symlink.")
	}
	dest := exec.CommandContext(ctx, "docker", "cp", "-a", "-", created+":"+path.Dir(folder))
	dest.Stdin = io.MultiReader(&header, pipe)
	if err = dest.Run(); err != nil {
		return fmt.Errorf("could not copy %s into the new volume; check Docker and free disk space: %w", folder, err)
	}
	return nil
}
