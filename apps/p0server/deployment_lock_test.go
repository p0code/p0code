package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestDeploymentDoesNotBlockStateWriters(t *testing.T) {
	db := store{dir: t.TempDir()}
	if err := db.save(&state{Config: config{BaseDomain: "example.test"}, Apps: map[string]app{}}); err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	entered := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- db.access(func(st *state) error {
			if err := st.claimApp("web"); err != nil {
				return err
			}
			if err := st.prepareApp("web", "web", func() error { close(entered); <-release; return nil }); err != nil {
				return err
			}
			st.Apps["web"] = app{Subdomain: "web"}
			return db.save(st)
		})
	}()
	select {
	case <-entered:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		t.Fatal("not started")
	}
	other := make(chan error, 1)
	go func() {
		other <- db.access(func(st *state) error {
			if st.claimApp("web") == nil {
				return errors.New("concurrent app modification allowed")
			}
			if err := st.claimApp("api"); err != nil {
				return err
			}
			st.Apps["api"] = app{Subdomain: "api"}
			issue(st, "new login", false)
			return db.save(st)
		})
	}()
	select {
	case err := <-other:
		close(release)
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("login and second app blocked")
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got, err := db.read()
	if err != nil || len(got.Tokens) != 1 || len(got.Apps) != 2 {
		t.Fatal("concurrent writes lost", err)
	}
}

func TestDeploymentRechecksSnapshot(t *testing.T) {
	for _, key := range []string{"app", "hostname", "config"} {
		t.Run(key, func(t *testing.T) {
			db := store{dir: t.TempDir()}
			err := db.access(func(st *state) error {
				if err := st.claimApp("web"); err != nil {
					return err
				}
				return st.prepareApp("web", "web", func() error {
					other := state{Apps: map[string]app{}}
					switch key {
					case "app":
						other.Apps["web"] = app{ID: "changed"}
					case "hostname":
						other.Apps["api"] = app{Subdomain: "web"}
					case "config":
						other.Config.Admin = "admin"
					}
					return db.save(&other)
				})
			})
			if err == nil {
				t.Fatal("accepted stale deployment")
			}
		})
	}
}

func TestCandidateJournalRecovery(t *testing.T) {
	for _, mode := range []string{"first", "replace", "committed", "foreign", "wrong-parent", "wrong-name", "missing-current", "retry"} {
		t.Run(mode, func(t *testing.T) {
			s := service{store: store{dir: t.TempDir()}, builds: newBuilds()}
			live, id := strings.Repeat("a", 64), strings.Repeat("b", 64)
			st := state{Apps: map[string]app{}}
			parent := live
			if mode == "first" {
				parent = ""
			} else {
				if mode == "committed" {
					live = id
				}
				st.Apps["web"] = app{ID: live}
			}
			if mode == "wrong-parent" {
				parent = strings.Repeat("c", 64)
			}
			if err := s.store.save(&st); err != nil {
				t.Fatal(err)
			}
			marker := filepath.Join(s.store.dir, "candidate-"+id)
			if err := atomicWrite(marker, []byte("web\n"+parent), 0600); err != nil {
				t.Fatal(err)
			}
			removed := false
			s.docker.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
				switch args[0] {
				case "ps":
					return []byte(id), nil
				case "container":
					target := args[len(args)-1]
					if mode == "missing-current" && target == live {
						return nil, errors.New("missing")
					}
					owner, name := deploymentOwner(s.store.dir), "web"
					if mode == "foreign" {
						owner = "other"
					}
					if mode == "wrong-name" && target == id {
						name = "other"
					}
					return fmt.Appendf(nil, `[{"Id":%q,"Config":{"Labels":{"dev.p0code.deploy.owner":%q,"dev.p0code.deploy.app":%q}}}]`, target, owner, name), nil
				case "rm":
					if strings.Join(args, " ") != "rm --force -- "+id {
						t.Fatal(args)
					}
					if mode == "retry" {
						return nil, errors.New("docker busy")
					}
					removed = true
				case "image":
				default:
					t.Fatal(args)
				}
				return nil, nil
			}
			if err := s.recoverDeployments(context.Background(), &st); err != nil {
				t.Fatal(err)
			}
			if removed != (mode == "first" || mode == "replace") {
				t.Fatalf("removed=%v", removed)
			}
			_, err := os.Stat(marker)
			if os.IsNotExist(err) != (removed || mode == "committed") {
				t.Fatalf("marker: %v", err)
			}
		})
	}
}

func TestDeployReleasesLockAndJournalsBeforeStart(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	if err := s.store.save(&state{Config: config{BaseDomain: "example.test"}, Apps: map[string]app{}}); err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("a", 64)
	marker := filepath.Join(s.store.dir, "candidate-"+id)
	started, checked, removed := false, false, false
	s.docker.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[0] != "rm" {
			unlock, err := lockFile(filepath.Join(s.store.dir, "state.lock"), syscall.LOCK_EX|syscall.LOCK_NB)
			if err != nil {
				t.Fatalf("state locked during %s: %v", args[0], err)
			}
			unlock()
		}
		switch args[0] {
		case "pull", "ps":
		case "image":
			return fmt.Appendf(nil, `[{"Id":"sha256:%s"}]`, id), nil
		case "create":
			return []byte(id), nil
		case "start":
			data, err := os.ReadFile(marker)
			if err != nil || string(data) != "web\n" {
				t.Fatal("missing candidate journal", err)
			}
			started = true
		case "container":
			checked = true
			return nil, errors.New("readiness failed")
		case "rm":
			removed = args[len(args)-1] == id
		default:
			t.Fatal(args)
		}
		return nil, nil
	}
	port := 80
	err := s.store.access(func(st *state) error {
		return s.deploy(context.Background(), st, deployInput{Name: "web", Port: &port, Source: source{Kind: "image", Image: "nginx"}})
	})
	if err == nil || !started || !checked || !removed {
		t.Fatalf("unexpected deployment result %v %v %v %v", err, started, checked, removed)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("marker retained after rollback")
	}
}
