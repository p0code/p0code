package tui

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
	"p0d/internal/rpcclient"
)

// Messages the connection goroutines send into the program.
type (
	connUpMsg struct {
		api        p0api.API
		conn       int
		url, token string
	}
	connDownMsg struct {
		err          error
		unauthorized bool
		retryIn      time.Duration
	}
	shellMsg  struct{ raw json.RawMessage }
	configMsg struct{ raw json.RawMessage }
	threadMsg struct {
		gen int
		raw json.RawMessage
	}
	streamErrMsg struct {
		what string
		err  error
	}
)

// connection keeps one socket to the backend open, redialing with backoff, and runs the
// shell and config subscriptions on each socket.
type connection struct {
	url, token string
	refresh    func(ctx context.Context, unauthorized bool) (url, token string, err error)
	// expect is the environment ID url must still report; empty skips the check.
	expect string
	send   func(tea.Msg)
}

func (c *connection) run(ctx context.Context) {
	backoff := 500 * time.Millisecond
	// fresh is set after a re-sign-in, so a token the server rejects twice signs out
	// instead of looping.
	fresh := false
	for n := 1; ctx.Err() == nil; n++ {
		dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		var client *rpcclient.Client
		var err error
		// A saved address can come to belong to another machine, which must not get the token.
		if c.expect != "" {
			err = rpcclient.CheckEnvironment(dctx, c.url, c.expect)
		}
		if err == nil {
			client, err = rpcclient.Dial(dctx, c.url, c.token, "tui")
		}
		cancel()
		if err != nil {
			unauthorized := errors.Is(err, rpcclient.ErrUnauthorized)
			if c.refresh != nil && !(unauthorized && fresh) {
				if url, token, rerr := c.refresh(ctx, unauthorized); rerr == nil && (url != c.url || token != c.token) {
					c.url, c.token, fresh = url, token, unauthorized
					continue
				}
			}
			if unauthorized {
				c.send(connDownMsg{err: err, unauthorized: true})
				return
			}
			c.send(connDownMsg{err: err, retryIn: backoff})
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, 10*time.Second)
			continue
		}
		fresh = false
		opened := time.Now()
		api := p0api.API{C: client}
		sctx, stop := context.WithCancel(ctx)
		go c.stream(sctx, client, "orchestration.subscribeShell", map[string]any{"requestCompletionMarker": true}, func(v json.RawMessage) tea.Msg { return shellMsg{v} })
		go c.stream(sctx, client, "subscribeServerConfig", nil, func(v json.RawMessage) tea.Msg { return configMsg{v} })
		c.send(connUpMsg{api: api, conn: n, url: c.url, token: c.token})
		select {
		case <-ctx.Done():
			stop()
			client.Close()
			return
		case <-client.Done():
		}
		stop()
		// A server that accepts and drops at once must not be redialed in a tight loop.
		if time.Since(opened) > 10*time.Second {
			backoff = 500 * time.Millisecond
		}
		c.send(connDownMsg{err: client.Err(), retryIn: backoff})
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 10*time.Second)
	}
}

func (c *connection) stream(ctx context.Context, client *rpcclient.Client, method string, payload any, wrap func(json.RawMessage) tea.Msg) {
	keepStreaming(ctx, client, method, func() error {
		return client.Stream(ctx, method, payload, func(v json.RawMessage) { c.send(wrap(v)) })
	}, c.send)
}

// subscribeThread streams one thread until ctx ends; gen tells stale streams apart.
func subscribeThread(ctx context.Context, api p0api.API, send func(tea.Msg), threadID string, gen int) {
	keepStreaming(ctx, api.C, "thread", func() error {
		return api.C.Stream(ctx, "orchestration.subscribeThread",
			map[string]any{"threadId": threadID, "requestCompletionMarker": true},
			func(v json.RawMessage) { send(threadMsg{gen: gen, raw: v}) })
	}, send)
}

// keepStreaming restarts a subscription that failed while its socket stayed up (e.g. p0d's
// legacy sidecar restarted). Each restart begins with a fresh snapshot. A closed socket
// is the connection loop's job.
func keepStreaming(ctx context.Context, client *rpcclient.Client, what string, stream func() error, send func(tea.Msg)) {
	delay := time.Second
	for {
		err := stream()
		if ctx.Err() != nil {
			return
		}
		select {
		case <-client.Done():
			return
		default:
		}
		if err != nil {
			send(streamErrMsg{what: what, err: err})
		}
		select {
		case <-ctx.Done():
			return
		case <-client.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, 15*time.Second)
	}
}
