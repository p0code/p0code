// Package rpcclient is a client for the effect/rpc JSON WebSocket that p0d serves on
// /ws. See docs/internals/backend-split/PROTOCOL.md.
package rpcclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	pingInterval = 5 * time.Second
	pingTimeout  = 15 * time.Second
	partPrefix   = "\x1e"
)

// readLimit bounds one message, whole or in parts.
var readLimit = 256 << 20

// ErrClosed is returned for calls made on, or pending when, the socket closes.
var ErrClosed = errors.New("connection closed")

// Failure is an RPC that ended in Exit Failure. Tag is the expected error's _tag,
// or "Die" / "Interrupt".
type Failure struct {
	Tag     string
	Message string
	Raw     json.RawMessage
}

func (f *Failure) Error() string {
	if f.Message != "" {
		return f.Message
	}
	return f.Tag
}

// Client is one /ws socket.
type Client struct {
	ws     *websocket.Conn
	ctx    context.Context
	cancel context.CancelCauseFunc

	writeMu sync.Mutex
	mu      sync.Mutex
	nextID  int64
	pending map[string]*pending
	lastIn  time.Time
}

type pending struct {
	chunks chan []json.RawMessage
	exit   chan error
	value  json.RawMessage
}

// Dial opens /ws on baseURL with a bearer token.
func Dial(ctx context.Context, baseURL, token, surface string) (*Client, error) {
	u, err := url.Parse(baseURL)
	if err != nil {
		return nil, err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return nil, fmt.Errorf("unsupported server address %q", baseURL)
	}
	u.Path = strings.TrimSuffix(u.Path, "/") + "/ws"
	q := url.Values{"orchestrationProtocol": {"2"}, "frameParts": {"1"}, "clientSurface": {surface}}
	u.RawQuery = q.Encode()
	header := http.Header{}
	if token != "" {
		header.Set("Authorization", "Bearer "+token)
	}
	ws, resp, err := websocket.Dial(ctx, u.String(), &websocket.DialOptions{HTTPHeader: header, HTTPClient: noRedirect})
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return nil, fmt.Errorf("%w: %v", ErrUnauthorized, err)
		}
		return nil, err
	}
	ws.SetReadLimit(int64(readLimit))
	cctx, cancel := context.WithCancelCause(context.Background())
	c := &Client{ws: ws, ctx: cctx, cancel: cancel, pending: map[string]*pending{}, lastIn: time.Now()}
	go c.readLoop()
	go c.pingLoop()
	return c, nil
}

// ErrUnauthorized means the server rejected the credential.
var ErrUnauthorized = errors.New("unauthorized")

// Done closes when the socket ends; Err then says why.
func (c *Client) Done() <-chan struct{} { return c.ctx.Done() }

func (c *Client) Err() error { return context.Cause(c.ctx) }

func (c *Client) Close() {
	c.cancel(ErrClosed)
	c.ws.Close(websocket.StatusNormalClosure, "")
}

func (c *Client) write(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(c.ctx, websocket.MessageText, b)
}

func (c *Client) pingLoop() {
	t := time.NewTicker(pingInterval)
	defer t.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-t.C:
			c.mu.Lock()
			idle := time.Since(c.lastIn)
			c.mu.Unlock()
			if idle > pingTimeout {
				c.fail(errors.New("server stopped answering"))
				return
			}
			c.write(map[string]string{"_tag": "Ping"})
		}
	}
}

func (c *Client) fail(err error) {
	c.cancel(err)
	c.ws.CloseNow()
}

func (c *Client) readLoop() {
	var parts strings.Builder
	for {
		_, frame, err := c.ws.Read(c.ctx)
		if err != nil {
			c.fail(fmt.Errorf("%w: %v", ErrClosed, err))
			return
		}
		c.mu.Lock()
		c.lastIn = time.Now()
		c.mu.Unlock()
		if parts.Len()+len(frame) > readLimit {
			c.fail(errors.New("the server sent a message that is too large"))
			return
		}
		if s := string(frame); strings.HasPrefix(s, partPrefix) {
			parts.WriteString(s[len(partPrefix):])
			continue
		} else if parts.Len() > 0 {
			parts.WriteString(s)
			frame = []byte(parts.String())
			parts.Reset()
		}
		c.dispatch(frame)
	}
}

type inbound struct {
	Tag       string            `json:"_tag"`
	RequestID json.RawMessage   `json:"requestId"`
	Values    []json.RawMessage `json:"values"`
	Exit      *struct {
		Tag   string            `json:"_tag"`
		Value json.RawMessage   `json:"value"`
		Cause []json.RawMessage `json:"cause"`
	} `json:"exit"`
	Defect json.RawMessage `json:"defect"`
}

func (c *Client) dispatch(frame []byte) {
	var msg inbound
	if json.Unmarshal(frame, &msg) != nil {
		return
	}
	switch msg.Tag {
	case "Chunk":
		c.mu.Lock()
		p := c.pending[string(msg.RequestID)]
		c.mu.Unlock()
		if p != nil && p.chunks != nil {
			select {
			case p.chunks <- msg.Values:
			case <-c.ctx.Done():
			}
		}
		c.write(map[string]any{"_tag": "Ack", "requestId": msg.RequestID})
	case "Exit":
		c.mu.Lock()
		p := c.pending[string(msg.RequestID)]
		delete(c.pending, string(msg.RequestID))
		c.mu.Unlock()
		if p == nil || msg.Exit == nil {
			return
		}
		if msg.Exit.Tag == "Success" {
			p.value = msg.Exit.Value
			p.exit <- nil
		} else {
			p.exit <- decodeCause(msg.Exit.Cause)
		}
	case "Defect":
		c.fail(&Failure{Tag: "Defect", Message: defectMessage(msg.Defect), Raw: msg.Defect})
	}
}

func decodeCause(cause []json.RawMessage) error {
	for _, raw := range cause {
		var entry struct {
			Tag    string          `json:"_tag"`
			Error  json.RawMessage `json:"error"`
			Defect json.RawMessage `json:"defect"`
		}
		json.Unmarshal(raw, &entry)
		switch entry.Tag {
		case "Fail":
			var e struct {
				Tag     string `json:"_tag"`
				Message string `json:"message"`
				Detail  string `json:"detail"`
			}
			json.Unmarshal(entry.Error, &e)
			msg := e.Message
			if msg == "" {
				msg = e.Detail
			}
			if msg == "" {
				msg = e.Tag
			}
			return &Failure{Tag: e.Tag, Message: msg, Raw: entry.Error}
		case "Die":
			return &Failure{Tag: "Die", Message: defectMessage(entry.Defect), Raw: entry.Defect}
		case "Interrupt":
			return &Failure{Tag: "Interrupt", Message: "interrupted"}
		}
	}
	return &Failure{Tag: "Unknown", Message: "request failed"}
}

func defectMessage(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var e struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Message != "" {
		return e.Message
	}
	return string(raw)
}

func (c *Client) start(method string, payload any, stream bool) (json.RawMessage, *pending, error) {
	if payload == nil {
		payload = map[string]any{}
	}
	c.mu.Lock()
	id := c.nextID
	c.nextID++
	p := &pending{exit: make(chan error, 1)}
	if stream {
		p.chunks = make(chan []json.RawMessage, 16)
	}
	key := strconv.FormatInt(id, 10)
	c.pending[key] = p
	c.mu.Unlock()
	rawID := json.RawMessage(key)
	err := c.write(map[string]any{"_tag": "Request", "id": rawID, "tag": method, "payload": payload, "headers": [][2]string{}})
	if err != nil {
		c.mu.Lock()
		delete(c.pending, key)
		c.mu.Unlock()
		return nil, nil, err
	}
	return rawID, p, nil
}

func (c *Client) interrupt(id json.RawMessage) {
	c.write(map[string]any{"_tag": "Interrupt", "requestId": id, "interruptors": []any{}})
}

// Call runs a unary RPC and decodes its success value into out (when non-nil).
func (c *Client) Call(ctx context.Context, method string, payload, out any) error {
	id, p, err := c.start(method, payload, false)
	if err != nil {
		return err
	}
	select {
	case err := <-p.exit:
		if err != nil || out == nil || len(p.value) == 0 {
			return err
		}
		return json.Unmarshal(p.value, out)
	case <-ctx.Done():
		c.interrupt(id)
		return ctx.Err()
	case <-c.ctx.Done():
		return c.Err()
	}
}

// Stream runs a streaming RPC, calling onValue for every value in order, until the
// stream ends, ctx ends (the request is interrupted), or the socket closes.
func (c *Client) Stream(ctx context.Context, method string, payload any, onValue func(json.RawMessage)) error {
	id, p, err := c.start(method, payload, true)
	if err != nil {
		return err
	}
	for {
		select {
		case values := <-p.chunks:
			for _, v := range values {
				onValue(v)
			}
		case err := <-p.exit:
			// Drain chunks that raced the exit.
			for {
				select {
				case values := <-p.chunks:
					for _, v := range values {
						onValue(v)
					}
				default:
					return err
				}
			}
		case <-ctx.Done():
			c.interrupt(id)
			return ctx.Err()
		case <-c.ctx.Done():
			return c.Err()
		}
	}
}
