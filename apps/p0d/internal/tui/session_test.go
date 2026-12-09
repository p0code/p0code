package tui

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	tea "charm.land/bubbletea/v2"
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
