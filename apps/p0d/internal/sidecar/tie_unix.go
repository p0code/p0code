//go:build !windows

package sidecar

import "os"

// tieToParent is Windows only: elsewhere p0d stops the server with a signal.
func tieToParent(*os.Process) error { return nil }
