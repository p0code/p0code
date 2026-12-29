package main

import (
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestAgentStorageRetryPreservesMountsAndStoppedApp(t *testing.T) {
	s, f := reliabilityService(t)
	id := f.add("storage", "exited", 32770)
	paths := []string{"/uploads", "/data"}
	var token string
	if err := s.store.access(func(st *state) error {
		_, token = issue(st, "agent", false)
		st.Apps["storage"] = app{ID: id, Current: st.Apps["one"].Current, Subdomain: "storage", Storage: paths}
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	h := s.handler()
	call := func(method, path, bearer, body string, want int) []byte {
		t.Helper()
		r := httptest.NewRequest(method, appPath+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+bearer)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, want, w.Body)
		}
		return w.Body.Bytes()
	}
	check := func(data []byte) {
		t.Helper()
		var got appView
		if err := json.Unmarshal(data, &got); err != nil || got.ContainerID != id || got.State != "exited" || !slices.Equal(got.Storage, paths) {
			t.Fatalf("storage retry changed the app: %s", data)
		}
	}
	var detail appDetailView
	if err := json.Unmarshal(call("GET", "/storage", token, "", 200), &detail); err != nil || detail.App.Name != "storage" {
		t.Fatal("could not look up an app named storage")
	}
	const route = "/storage/storage"
	const retry = `{"path":"/data"}`
	call("POST", route, "wrong", retry, 401)
	call("POST", "/missing/storage", token, retry, 404)
	call("POST", route, token, `{"storage":[]}`, 400)
	call("POST", route, token, `{"path":"/data","action":"remove"}`, 400)
	call("POST", route, token, `{"path":"/data/orders"}`, 400)
	check(call("POST", route, token, retry, 200))

	ctx := t.Context()
	a, b := mcp.NewInMemoryTransports()
	server, err := mcpWithToken(s, token).Connect(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	request := &mcp.CallToolParams{Name: "add_app_storage", Arguments: map[string]string{"name": "storage", "path": "/data"}}
	result, err := client.CallTool(ctx, request)
	if err != nil || result.IsError {
		t.Fatalf("MCP retry: %v %v", result, err)
	}
	raw, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	check(raw)
	if err := s.store.access(func(st *state) error { st.Tokens = nil; return s.store.save(st) }); err != nil {
		t.Fatal(err)
	}
	if result, err := client.CallTool(ctx, request); err != nil || !result.IsError {
		t.Fatalf("MCP retry after token revocation: %v %v", result, err)
	}
	for _, call := range f.calls {
		if !strings.HasPrefix(call, "container ") {
			t.Fatalf("unexpected Docker operation: %s", call)
		}
	}
}
