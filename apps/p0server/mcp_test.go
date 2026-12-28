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

func mcpWithToken(s service, token string) *mcp.Server {
	tools := s.mcpServer()
	// The HTTP endpoint hands tools the request's headers; an in-memory transport has none.
	tools.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if call, ok := req.(*mcp.CallToolRequest); ok {
				call.Extra = &mcp.RequestExtra{Header: http.Header{"Authorization": {"Bearer " + token}}}
			}
			return next(ctx, method, req)
		}
	})
	return tools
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

func TestMcpChangeRechecksTokenUnderTheLock(t *testing.T) {
	s, token := tokenService(t)
	req := &mcp.CallToolRequest{Extra: &mcp.RequestExtra{Header: http.Header{"Authorization": {"Bearer " + token}}}}
	runs := 0
	change := func(*state) error { runs++; return nil }
	if err := s.mcpAccess(req, change); err != nil || runs != 1 {
		t.Fatalf("live token: %v, ran %d times", err, runs)
	}
	// Revoked after the request was let in, while it waited for the lock.
	if err := s.store.access(func(st *state) error { st.Tokens = nil; return s.store.save(st) }); err != nil {
		t.Fatal(err)
	}
	if err := s.mcpAccess(req, change); err == nil || runs != 1 {
		t.Fatalf("revoked token: %v, ran %d times", err, runs)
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
	for _, want := range []string{"list_apps", "deploy_app", "app_status", "app_logs", "app_action", "app_domains", "configure_app_domains", "app_traffic", "configure_app_traffic", "list_databases", "link_database", "request_public_port", "public_port_status"} {
		if !names[want] {
			t.Fatalf("missing tool %s in %v", want, names)
		}
	}

	refused, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "configure_app_domains", Arguments: map[string]any{"name": "shop", "cloudflareOnly": false}})
	if err != nil {
		t.Fatal(err)
	}
	if text, _ := refused.Content[0].(*mcp.TextContent); !refused.IsError || text == nil || text.Text != errCloudflareOff.Error() {
		t.Fatalf("turning off Cloudflare: %+v", refused.Content)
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

func TestPortalMcpClient(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	st := authState()
	_, cookie := issue(&st, "admin", true)
	deploy, bearer := issue(&st, "deploy", false)
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	origin := st.Config.url(st.Config.Admin)
	const path = "/api/portal/mcp-tokens"
	call := func(method, url, body, token, from string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, origin+url, strings.NewReader(body))
		if token == "" {
			r.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
		} else {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		if from != "" {
			r.Header.Set("Origin", from)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: got %d want %d", url, w.Code, want)
		}
		if url == path && want == 200 && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable client response")
		}
		return w.Body.String()
	}
	const body = `{"label":"Claude"}`
	call("POST", path, body, "", "https://other.example", 403)
	call("POST", path, body, bearer, origin, 401)
	call("POST", path, `{"label":" "}`, "", origin, 400)
	var client struct{ ID, Token string }
	if err := json.Unmarshal([]byte(call("POST", path, body, "", origin, 200)), &client); err != nil || client.Token == "" || client.ID == "" {
		t.Fatal("missing client")
	}
	list := call("GET", path, "", "", "", 200)
	if strings.Contains(list, client.Token) || strings.Contains(list, digest(client.Token)) || !strings.Contains(list, "Claude") || strings.Contains(list, deploy.ID) {
		t.Fatal("unsafe token list")
	}
	const init = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
	call("POST", mcpPath, init, client.Token, "", 200)
	call("GET", "/api/deploy/server", "", client.Token, "", 401)
	call("GET", path, "", client.Token, "", 401)
	call("POST", path+"/revoke", `{"id":"`+deploy.ID+`"}`, "", origin, 400)
	call("POST", path+"/revoke", `{"id":"`+client.ID+`"}`, "", origin, 200)
	call("POST", mcpPath, init, client.Token, "", 401)
	call("POST", mcpPath, init, bearer, "", 200)
}
