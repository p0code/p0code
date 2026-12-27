package main

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"runtime"
	"strconv"
	"syscall"
)

const defaultDataDir = "/var/lib/p0server"
const serviceAccount = "p0server"

// Lets `sudo p0s connect` work on an installed service by giving up root for good before any
// private state is opened. The caller still checks the data owner afterwards.
func leaveRootForConnect(command, dir string) error {
	if runtime.GOOS != "linux" || command != "connect" || dir != defaultDataDir || os.Geteuid() != 0 {
		return nil
	}
	uid, gid, ok, err := serviceIdentity(dir, user.Lookup)
	if err != nil || !ok {
		return err
	}
	return dropPrivileges(uid, gid)
}

// The installer's account name picks the identity, never the directory's owner. The owner only has
// to agree, so any other setup keeps the usual ownership error.
func serviceIdentity(dir string, lookup func(string) (*user.User, error)) (uid, gid int, ok bool, err error) {
	account, err := lookup(serviceAccount)
	var unknown user.UnknownUserError
	if errors.As(err, &unknown) {
		return 0, 0, false, nil
	}
	if err != nil {
		return 0, 0, false, fmt.Errorf("look up service user: %w", err)
	}
	uid, uidErr := strconv.Atoi(account.Uid)
	gid, gidErr := strconv.Atoi(account.Gid)
	if err := errors.Join(uidErr, gidErr); err != nil {
		return 0, 0, false, fmt.Errorf("look up service user: %w", err)
	}
	if uid <= 0 || gid <= 0 {
		return 0, 0, false, nil
	}
	info, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return 0, 0, false, nil
	}
	if err != nil {
		return 0, 0, false, err
	}
	return uid, gid, int(info.Sys().(*syscall.Stat_t).Uid) == uid, nil
}

// From root, setgid and setuid replace the real, effective and saved IDs on every thread, which also
// clears capabilities. Groups go first, while root may still change them. The docker group is left
// out because connect only touches p0server's own state.
func dropPrivileges(uid, gid int) error {
	if err := syscall.Setgroups([]int{gid}); err != nil {
		return fmt.Errorf("drop root groups: %w", err)
	}
	if err := syscall.Setgid(gid); err != nil {
		return fmt.Errorf("switch to service group: %w", err)
	}
	if err := syscall.Setuid(uid); err != nil {
		return fmt.Errorf("switch to service user: %w", err)
	}
	groups, err := syscall.Getgroups()
	if err != nil {
		return fmt.Errorf("check service groups: %w", err)
	}
	if syscall.Getuid() != uid || syscall.Geteuid() != uid || syscall.Getgid() != gid || syscall.Getegid() != gid ||
		len(groups) != 1 || groups[0] != gid || syscall.Setuid(0) == nil || syscall.Setgid(0) == nil {
		return errors.New("could not permanently give up root; run sudo -u p0server p0s connect")
	}
	// Match the service: private files, and nothing inherited from root's environment.
	syscall.Umask(0077)
	os.Clearenv()
	return nil
}
