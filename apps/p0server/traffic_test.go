package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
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
	st.Apps["one"] = a
	s := service{listen: defaultListen, store: store{dir: t.TempDir()}, docker: docker{run: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return []byte(`[{"Id":"` + a.ID + `","State":{"Status":"running"},"Config":{"Labels":{"dev.p0code.deploy.app":"one"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"32000"}]}}}]`), nil
	}}}
	ctx := context.Background()
	off := string(s.snippet(ctx, &st, ""))
	if strings.Contains(off, "output net") || strings.Contains(off, "@private_files") {
		t.Fatal("not opt-in")
	}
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
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"192.0.2.1\n}", "0.0.0.0/0", "::/0", "10.1.1.1/8", "host.test"} {
		_, err := s.setTraffic(ctx, trafficInput{Name: "one", BlockedIPs: &[]string{bad}})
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
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	a, b := mcp.NewInMemoryTransports()
	server, err := s.mcpServer().Connect(ctx, a, nil)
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
