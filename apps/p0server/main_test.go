package main

import (
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func TestDataOwnerPreventsCredentialStateReplacement(t *testing.T) {
	dir := t.TempDir()
	if err := checkDataOwner(dir, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	if err := checkDataOwner(dir, os.Geteuid()+1); err == nil {
		t.Fatal("a different user could replace private state with a file the service cannot read")
	}
	if err := checkDataOwner(filepath.Join(dir, "new"), os.Geteuid()); err != nil {
		t.Fatal(err)
	}
}

func TestEnvKeysKeepsValuesAndPreviousSettingsPrivate(t *testing.T) {
	s := store{dir: t.TempDir()}
	if err := s.save(&state{Apps: map[string]app{
		"staging": {
			Current:  revision{Env: map[string]string{"ZONE": "west", "TOKEN": "staging-secret", "DEBUG": ""}},
			Previous: &revision{Env: map[string]string{"RETIRED": "old-secret"}},
			Database: "managed",
		},
		"production": {Current: revision{Env: map[string]string{"TOKEN": "", "REGION": "east"}}},
	}}); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"staging"}, "DEBUG\nTOKEN\nZONE\n"},
		{[]string{"--json", "staging"}, `{"staging":["DEBUG","TOKEN","ZONE"]}` + "\n"},
		{[]string{"staging", "production"}, "Only in staging: DEBUG, ZONE\nOnly in production: REGION\n"},
		{[]string{"--json", "staging", "production"}, `{"production":["REGION"],"staging":["DEBUG","ZONE"]}` + "\n"},
	} {
		var out strings.Builder
		if err := s.envKeysCLI(test.args, &out); err != nil {
			t.Fatal(err)
		}
		if got := out.String(); got != test.want {
			t.Errorf("env-keys %v: got %q, want %q", test.args, got, test.want)
		}
	}
}

func TestRootConnectOnlyBecomesTheInstalledServiceUser(t *testing.T) {
	const uid = 65534
	owned := t.TempDir()
	owner := os.Geteuid()
	if owner == 0 {
		owner = uid
		if err := os.Chown(owned, owner, owner); err != nil {
			t.Fatal(err)
		}
	}
	account := func(uid, gid int) func(string) (*user.User, error) {
		return func(name string) (*user.User, error) {
			if name != "p0server" {
				t.Fatalf("looked up %q", name)
			}
			return &user.User{Uid: strconv.Itoa(uid), Gid: strconv.Itoa(gid)}, nil
		}
	}
	failing := func(err error) func(string) (*user.User, error) {
		return func(string) (*user.User, error) { return nil, err }
	}
	for _, test := range []struct {
		name    string
		dir     string
		lookup  func(string) (*user.User, error)
		ok, err bool
	}{
		{"installed service", owned, account(owner, 1234), true, false},
		{"directory owned by someone else", owned, account(owner+1, 1234), false, false},
		{"root service user", owned, account(0, 1234), false, false},
		{"root service group", owned, account(owner, 0), false, false},
		{"not installed", owned, failing(user.UnknownUserError("p0server")), false, false},
		{"missing directory", filepath.Join(owned, "new"), account(owner, 1234), false, false},
		{"failed lookup", owned, failing(errors.New("unavailable")), false, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			gotUID, gotGID, ok, err := serviceIdentity(test.dir, test.lookup)
			if ok != test.ok || (err != nil) != test.err {
				t.Fatalf("ok %v, error %v", ok, err)
			}
			if ok && (gotUID != owner || gotGID != 1234) {
				t.Fatalf("identity %d:%d", gotUID, gotGID)
			}
		})
	}
}

// Needs root on Linux, such as a throwaway container. The child process gives up root, not the test.
func TestDropPrivilegesIsPermanent(t *testing.T) {
	const id = 65534
	if os.Getenv("P0S_TEST_DROP") == "1" {
		if err := dropPrivileges(id, id); err != nil {
			t.Fatal(err)
		}
		if len(os.Environ()) != 0 {
			t.Fatal("root's environment was kept")
		}
		// Other threads must have changed too, so try from several goroutines.
		results := make(chan error)
		for range 32 {
			go func() {
				runtime.LockOSThread()
				_, err := os.ReadFile("/etc/shadow")
				results <- err
			}()
		}
		for range 32 {
			if err := <-results; !errors.Is(err, os.ErrPermission) {
				t.Errorf("read a root-only file: %v", err)
			}
		}
		return
	}
	if runtime.GOOS != "linux" || os.Geteuid() != 0 {
		t.Skip("requires root on Linux")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDropPrivilegesIsPermanent$")
	cmd.Env = append(os.Environ(), "P0S_TEST_DROP=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
