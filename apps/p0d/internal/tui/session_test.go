package tui

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/coder/websocket"
)

func TestSavedTokenIsNotSentToADifferentMachine(t *testing.T) {
	sent := ""
	stranger := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent += r.Header.Get("Authorization")
		w.Write([]byte(`{"environmentId":"someone-else"}`))
	}))
	defer stranger.Close()

	ctx, cancel := context.WithCancel(t.Context())
	var down connDownMsg
	c := &connection{url: stranger.URL, token: "session", expect: "env-1", send: func(msg tea.Msg) {
		down, _ = msg.(connDownMsg)
		cancel()
	}}
	c.run(ctx)

	if sent != "" || down.err == nil {
		t.Fatalf("sent %q, err %v", sent, down.err)
	}
}

func TestDroppedConnectionsAreRedialedWithBackoff(t *testing.T) {
	var dials atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dials.Add(1)
		if ws, err := websocket.Accept(w, r, nil); err == nil {
			ws.CloseNow()
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 1200*time.Millisecond)
	defer cancel()
	(&connection{url: server.URL, token: "session", send: func(tea.Msg) {}}).run(ctx)
	if n := dials.Load(); n < 2 || n > 3 {
		t.Fatalf("%d dials in 1.2 s", n)
	}
}
