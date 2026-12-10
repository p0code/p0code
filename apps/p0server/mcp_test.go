package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// tokenService returns a service with one deploy token, and that token.
func tokenService(t *testing.T) (service, string) {
	t.Helper()
	s := service{store: store{dir: t.TempDir()}, listen: defaultListen}
	var token string
	err := s.store.access(func(st *state) error {
		c, issued := issue(st, "mcp test", false)
		token = issued
		_ = c
		st.Config = config{BaseDomain: "apps.example.com"}
		return s.store.save(st)
	})
	if err != nil {
		t.Fatal(err)
	}
	return s, token
}

func TestMcpRequiresBearerToken(t *testing.T) {
	s, _ := tokenService(t)
	h := s.handler()
	body := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
	for _, test := range []struct {
		name   string
		header string
		cookie *http.Cookie
		status int
	}{
		{name: "missing", status: 401},
		{name: "wrong token", header: "Bearer p0s_wrong", status: 401},
		{name: "not a bearer", header: "p0s_token", status: 401},
		{name: "session cookie is not enough", cookie: &http.Cookie{Name: cookieName, Value: "p0s_x"}, status: 401},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+mcpPath, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			if test.header != "" {
				req.Header.Set("Authorization", test.header)
			}
			if test.cookie != nil {
				req.AddCookie(test.cookie)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != test.status {
				t.Fatalf("status %d, want %d: %s", rec.Code, test.status, rec.Body)
			}
		})
	}
}

func TestMcpListApps(t *testing.T) {
	s, token := tokenService(t)
	fake := func(_ context.Context, bin string, args ...string) ([]byte, error) {
		if bin != "docker" || args[0] != "version" {
			return nil, io.ErrUnexpectedEOF
		}
		return []byte("27.1.1\n"), nil
	}
	s.run = fake
	s.docker = docker{run: fake}
	server := httptest.NewServer(s.handler())
	defer server.Close()

	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	transport := &mcp.StreamableClientTransport{
		Endpoint:             server.URL + mcpPath,
		DisableStandaloneSSE: true,
		HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			r.Header.Set("Authorization", "Bearer "+token)
			return http.DefaultTransport.RoundTrip(r)
		})},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	session, err := client.Connect(ctx, transport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()

	tools, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	names := make(map[string]bool, len(tools.Tools))
	for _, tool := range tools.Tools {
		names[tool.Name] = true
	}
	for _, want := range []string{"list_apps", "deploy_app", "app_status", "app_logs", "app_action"} {
		if !names[want] {
			t.Fatalf("missing tool %s in %v", want, names)
		}
	}

	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_apps", Arguments: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError {
		t.Fatalf("tool error: %v", result.Content)
	}
	raw, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var list appListView
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	if !list.Engine.Available || list.Engine.Version == nil || *list.Engine.Version != "27.1.1" {
		t.Fatalf("unexpected engine: %+v", list.Engine)
	}
	if len(list.Apps) != 0 {
		t.Fatalf("unexpected apps: %+v", list.Apps)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestLoopbackMcpURL(t *testing.T) {
	for _, test := range []struct{ listen, want string }{
		{"127.0.0.1:3780", "http://127.0.0.1:3780/mcp"},
		{"0.0.0.0:8080", "http://127.0.0.1:8080/mcp"},
		{":8080", "http://127.0.0.1:8080/mcp"},
		{"[::]:8080", "http://127.0.0.1:8080/mcp"},
		{"[::1]:3780", "http://[::1]:3780/mcp"},
	} {
		if got := loopbackMcpURL(test.listen); got != test.want {
			t.Errorf("loopbackMcpURL(%q) = %q, want %q", test.listen, got, test.want)
		}
	}
}
