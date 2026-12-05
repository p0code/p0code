//go:build !windows

package main

import (
	"errors"
	"syscall"
)

// processGone reports whether pid no longer exists. A process we may not signal still exists.
func processGone(pid int) bool {
	err := syscall.Kill(pid, 0)
	return errors.Is(err, syscall.ESRCH)
}
