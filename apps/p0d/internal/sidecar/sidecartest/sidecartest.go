// Package sidecartest plays the legacy server's side of the sidecar protocol, for tests.
package sidecartest

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log"
	"net/http"
	"os"
)

// Prove answers the startup challenge as apps/server does.
func Prove(w http.ResponseWriter, r *http.Request) {
	mac := hmac.New(sha256.New, []byte(os.Getenv("P0D_INTERNAL_TOKEN")))
	mac.Write([]byte("t3-desktop-readiness:" + r.URL.Query().Get("challenge")))
	io.WriteString(w, hex.EncodeToString(mac.Sum(nil)))
}

// Serve proves itself, serves handler on the --port p0d passed, and exits when p0d is gone.
func Serve(handler http.Handler) {
	port := ""
	for i, arg := range os.Args {
		if arg == "--port" {
			port = os.Args[i+1]
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/t3/desktop-readiness", Prove)
	mux.Handle("/", handler)
	if os.Getenv("P0D_LIFELINE") == "stdin" {
		go func() {
			io.Copy(io.Discard, os.Stdin)
			os.Exit(0)
		}()
	}
	log.Fatal(http.ListenAndServe("127.0.0.1:"+port, mux))
}
