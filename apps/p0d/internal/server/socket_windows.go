package server

import (
	"errors"
	"net"
)

// The socket's sign-in rests on Unix file permissions, so Windows keeps the network port.
func listenSocket(string) (net.Listener, error) {
	return nil, errors.New("--socket is not supported on Windows")
}
