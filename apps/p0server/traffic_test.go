package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"time"
)

func TestTrafficWindow(t *testing.T) {
	st := authState()
	a := st.Apps["one"]
	a.Domains = []string{"shop.example.test"}
	a.AnalyticsSince = time.Now().Add(-48 * time.Hour)
	st.Apps["one"] = a
	b := &trafficBuffer{}
	hit := func(host, ip string, status int, at time.Time) {
		b.record(fmt.Appendf(nil, `{"request":{"remote_ip":%q,"host":%q,"headers":{"X-Forwarded-For":["1.2.3.4"]}},"status":%d}`, ip, host, status), at)
	}
	now := time.Now()
	hit("two.apps.example.test", "192.0.2.2", 200, now)
	hit("one.apps.example.test", "192.0.2.1", 200, now.Add(-25*time.Hour))
	hit("one.apps.example.test", "invalid", 200, now)
	hit("one.apps.example.test", "192.0.2.1", 403, now)
	hit("SHOP.example.test:443", "192.0.2.1", 200, now)
	hit("shop.example.test", "2001:db8::1", 503, now)
	v, err := b.view(&st, "one")
	if err != nil || v.Requests != 3 || v.Forbidden != 1 || v.Errors != 1 || v.Unique != 2 || v.Top[0].IP != "192.0.2.1" || v.Top[0].Requests != 2 {
		t.Fatalf("%+v %v", v, err)
	}
	for i := 0; i < maxVisits+1; i++ {
		hit("shop.example.test", "192.0.2.99", 200, now)
	}
	v, _ = b.view(&st, "one")
	if v.Requests != maxVisits || v.Unique != 1 || v.Forbidden != 0 {
		t.Fatal(v)
	}
	a.AnalyticsSince = time.Time{}
	st.Apps["one"] = a
	v, _ = b.view(&st, "one")
	if len(v.Top) != 0 || v.Requests != 0 {
		t.Fatal("disabled analytics exposed visitors")
	}
}

func TestTrafficListener(t *testing.T) {
	b := startTraffic("127.0.0.1:0", t.TempDir())
	defer b.close()
	if b.conn == nil {
		t.Fatal("no listener")
	}
	c, err := net.Dial("udp", b.conn.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err = c.Write([]byte(`{"request":{"remote_ip":"192.0.2.2","host":"one.apps.example.test"},"status":200}`)); err != nil {
		t.Fatal(err)
	}
	st := authState()
	a := st.Apps["one"]
	a.AnalyticsSince = time.Now().Add(-time.Minute)
	st.Apps["one"] = a
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
		if v, _ := b.view(&st, "one"); v.Requests == 1 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("packet not counted")
}

func TestTrafficRoutes(t *testing.T) {
	st := authState()
	a := st.Apps["one"]
	a.ID = strings.Repeat("a", 64)
	a.Current.Port = 80
	a.Domains = []string{"shop.example.test"}
	st.Apps["one"] = a
	s := service{listen: defaultListen, store: store{dir: t.TempDir()}, docker: docker{run: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return []byte(`[{"Id":"` + a.ID + `","State":{"Status":"running"},"Config":{"Labels":{"dev.p0code.deploy.app":"one"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"32000"}]}}}]`), nil
	}}}
	ctx := context.Background()
	off := string(s.snippet(ctx, &st, ""))
	if strings.Contains(off, "output net") || strings.Contains(off, "@private_files") || strings.Contains(off, "crowdsec") || strings.Contains(off, "appsec") {
		t.Fatal("not opt-in")
	}
	st.Config.CrowdSec = "ip"
	ip := string(s.snippet(ctx, &st, ""))
	if strings.Count(ip, "  crowdsec\n") != 2 || strings.Contains(ip, "appsec") || strings.Contains(ip, "@private_files") {
		t.Fatalf("expected IP checks on the admin and running app only: %s", ip)
	}
	st.Config.CrowdSec = "appsec"
	a.WAF = true
	a.AnalyticsSince = time.Now()
	a.BlockedIPs = []string{"192.0.2.0/24"}
	st.Apps["one"] = a
	on := string(s.snippet(ctx, &st, ""))
	for _, want := range []string{"output net udp/" + defaultListen, "request>headers delete", "request>uri delete", "resp_headers delete", "@blocked remote_ip 192.0.2.0/24", "respond @private_files 403", "forward_auth"} {
		if !strings.Contains(on, want) {
			t.Fatalf("missing %s: %s", want, on)
		}
	}
	if strings.Index(on, "@private_files") > strings.Index(on, "forward_auth") {
		t.Fatal("wrong auth order")
	}
	for _, want := range []string{
		"admin.apps.example.test {\n route {\n  crowdsec\n  appsec\n reverse_proxy " + defaultListen,
		"one.apps.example.test, shop.example.test {",
		"  respond @blocked 403\n  crowdsec\n  appsec\n  @sign_in",
	} {
		if !strings.Contains(on, want) {
			t.Fatalf("missing %q: %s", want, on)
		}
	}
	if v, err := s.traffic.view(&st, "one"); err != nil || v.CrowdSec != "appsec" || !v.WAF {
		t.Fatalf("unexpected traffic policy %+v: %v", v, err)
	}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"192.0.2.1\n}", "0.0.0.0/0", "::/0", "10.1.1.1/8", "host.test"} {
		_, err := s.setTraffic(ctx, trafficInput{Name: "one", BlockedIPs: &[]string{bad}}, s.store.access)
		if err == nil || !strings.Contains(err.Error(), "canonical") {
			t.Fatalf("%s: %v", bad, err)
		}
	}
}

func TestTrafficTools(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "p0server.caddy")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s := service{store: store{dir: dir}, listen: defaultListen, traffic: startTraffic("127.0.0.1:0", dir)}
	defer s.traffic.close()
	id := strings.Repeat("a", 64)
	s.run = func(_ context.Context, bin string, args ...string) ([]byte, error) {
		if bin == "docker" {
			return []byte(`[{"Id":"` + id + `","State":{"Status":"running"},"Config":{"Labels":{"dev.p0code.deploy.app":"one"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"32000"}]}}}]`), nil
		}
		if args[0] == "adapt" {
			return []byte(`{"apps":{"http":{"servers":{"test":{"routes":[{"match":[{"host":["one.apps.example.com"]}]}]}}}}}`), nil
		}
		return nil, nil
	}
	s.docker = docker{run: s.run}
	st := state{Config: config{BaseDomain: "apps.example.com"}, Apps: map[string]app{"one": {ID: id, Subdomain: "one", Current: revision{Port: 80}}}, Snippet: path}
	_, token := issue(&st, "traffic test", false)
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	a, b := mcp.NewInMemoryTransports()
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
	server, err := tools.Connect(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	call := func(name string, args map[string]any) trafficView {
		t.Helper()
		result, err := client.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatal(err)
		}
		if result.IsError {
			t.Fatal(result.Content)
		}
		data, err := json.Marshal(result.StructuredContent)
		if err != nil {
			t.Fatal(err)
		}
		var v trafficView
		if err := json.Unmarshal(data, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	for _, enabled := range []bool{true, false} {
		call("configure_app_traffic", map[string]any{"name": "one", "waf": enabled, "analytics": enabled, "blockedIps": []string{"192.0.2.1"}})
		v := call("app_traffic", map[string]any{"name": "one"})
		snippet, err := os.ReadFile(path)
		if err != nil || v.WAF != enabled || v.Analytics != enabled || strings.Contains(string(snippet), "@blocked") != enabled || strings.Contains(string(snippet), "output net") != enabled {
			t.Fatalf("%v %+v %s", err, v, snippet)
		}
	}
}

func TestCrowdSecConfig(t *testing.T) {
	dir := t.TempDir()
	st := state{
		Config:    config{BaseDomain: "apps.example.test", TLS: true, Admin: "admin"},
		AuthEpoch: "initial",
		Tokens:    []credential{{ID: "session", Session: true}},
		Snippet:   filepath.Join(dir, "p0server.caddy"),
	}
	if err := os.WriteFile(st.Snippet, nil, 0600); err != nil {
		t.Fatal(err)
	}
	s := service{store: store{dir: dir}, listen: defaultListen}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	const ip = `{"api_url":"http://127.0.0.1:8080/","api_key":"test-sentinel"}`
	const appsec = `{"api_url":"http://127.0.0.1:8080/","api_key":"test-sentinel","appsec_url":"http://[::1]:7422","appsec_max_body_bytes":65536}`
	settings := ip
	failValidation := false
	reloads := 0
	s.run = func(_ context.Context, bin string, args ...string) ([]byte, error) {
		if bin != "caddy" {
			t.Fatalf("unexpected command %s", bin)
		}
		switch args[0] {
		case "adapt":
			return fmt.Appendf(nil, `{"apps":{"crowdsec":%s,"http":{"servers":{"test":{"routes":[{"match":[{"host":["admin.apps.example.test"]}]},{"match":[{"host":["admin.apps.example.test"]}]}]}}}}}`, settings), nil
		case "validate":
			if failValidation {
				return []byte("test-sentinel"), fmt.Errorf("validation failed")
			}
		case "reload":
			reloads++
		default:
			t.Fatalf("unexpected caddy action %v", args)
		}
		return nil, nil
	}
	set := func(mode string) error { return s.configCLI([]string{"set", "crowdsec", mode}) }
	check := func(mode string, count int) {
		t.Helper()
		saved, err := s.store.read()
		if err != nil || saved.Config.CrowdSec != mode || reloads != count || saved.AuthEpoch != "initial" || len(saved.Tokens) != 1 {
			t.Fatalf("expected mode %q with sessions intact and %d reloads, got %+v after %d reloads: %v", mode, count, saved, reloads, err)
		}
		for _, path := range []string{st.Snippet, filepath.Join(dir, "state.json")} {
			data, err := os.ReadFile(path)
			if err != nil || strings.Contains(string(data), "test-sentinel") {
				t.Fatalf("failed key isolation for %s: %v", path, err)
			}
			if path == st.Snippet && (strings.Contains(string(data), "crowdsec") != (mode != "") || strings.Contains(string(data), "appsec") != (mode == "appsec")) {
				t.Fatalf("wrong routes for %q: %s", mode, data)
			}
		}
	}
	if err := set("ip"); err != nil {
		t.Fatal(err)
	}
	check("ip", 1)
	if err := set("bad"); err == nil {
		t.Fatal("accepted invalid policy")
	}
	for _, bad := range []string{
		"null", ip,
		strings.Replace(appsec, "127.0.0.1", "192.0.2.10", 1),
		strings.Replace(appsec, "[::1]", "example.test", 1),
		strings.Replace(appsec, "65536", "0", 1),
	} {
		settings = bad
		if err := set("appsec"); err == nil || !strings.Contains(err.Error(), "CrowdSec") {
			t.Fatalf("unexpected result for %s: %v", settings, err)
		}
		check("ip", 1)
	}
	settings = appsec
	failValidation = true
	if err := set("appsec"); err == nil || strings.Contains(err.Error(), "test-sentinel") {
		t.Fatalf("unsafe Caddy validation result: %v", err)
	}
	check("ip", 1)
	failValidation = false
	if err := set("appsec"); err != nil {
		t.Fatal(err)
	}
	check("appsec", 2)
	if err := set("off"); err != nil {
		t.Fatal(err)
	}
	check("", 3)
}
