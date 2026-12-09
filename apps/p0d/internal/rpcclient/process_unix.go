//go:build !windows

package rpcclient

import (
	"errors"
	"syscall"
)

// processAlive mirrors isProcessAlive in apps/server/src/serverRuntimeState.ts: signal 0
// only probes, and EPERM still means the process exists.
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
