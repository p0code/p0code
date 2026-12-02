//go:build windows

package main

// processGone is unknown on Windows, so --exit-with-parent never ends p0d there.
func processGone(pid int) bool { return false }
