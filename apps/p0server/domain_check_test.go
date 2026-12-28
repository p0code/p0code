package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestDomainCheck(t *testing.T) {
	const server, edge, stranger = "203.0.113.7", "104.21.57.191", "198.51.100.9"
	noEdge := errors.New("tls: handshake failure")
	for _, test := range []struct {
		name          string
		addresses     []string
		unknownServer bool
		cert          bool
		status        int
		location      string
		getErr        error
		cloudflare    bool
		want          string
		message       string
	}{
		{name: "no record", want: "dns-missing", message: "Add a CNAME from shop.my.test to cname.apps.example.test"},
		{name: "unknown server despite valid certificate", unknownServer: true, addresses: []string{stranger}, cert: true, want: "dns-error", message: "cname.apps.example.test"},
		{name: "unknown server with mixed records", unknownServer: true, addresses: []string{edge, stranger}, cert: true, want: "dns-error"},
		{name: "unknown server behind Cloudflare", unknownServer: true, addresses: []string{edge}, cert: true, status: 200, want: "ready"},
		{name: "another server", addresses: []string{stranger}, cert: true, want: "dns-elsewhere", message: stranger},
		{name: "stale AAAA beside a correct A", addresses: []string{server, "2001:db8::9"}, cert: true, want: "dns-elsewhere", message: "2001:db8::9"},
		{name: "waiting for a certificate", addresses: []string{server}, want: "certificate-pending"},
		{name: "direct", addresses: []string{server}, cert: true, want: "ready"},
		{name: "IPv4-mapped", addresses: []string{"::ffff:" + server}, cert: true, want: "ready"},
		{name: "direct but Cloudflare required", addresses: []string{server}, cert: true, cloudflare: true, want: "not-proxied", message: "403"},
		{name: "proxied", addresses: []string{edge, "2606:4700::1"}, cert: true, status: 200, cloudflare: true, want: "ready"},
		{name: "proxied app error is not a DNS problem", addresses: []string{edge}, cert: true, status: 502, want: "ready"},
		{name: "525 before the certificate", addresses: []string{edge}, status: 525, want: "certificate-pending", message: "525"},
		{name: "525 with a certificate", addresses: []string{edge}, cert: true, status: 525, want: "cloudflare-error", message: "cname.apps.example.test"},
		{name: "flexible TLS loops", addresses: []string{edge}, cert: true, status: 308, location: "https://shop.my.test/", want: "cloudflare-error", message: "Full (strict)"},
		{name: "proxied to another origin", addresses: []string{edge}, status: 200, want: "dns-elsewhere"},
		{name: "no Cloudflare certificate", addresses: []string{edge}, cert: true, getErr: noEdge, want: "cloudflare-error"},
		{name: "Cloudflare timeout", addresses: []string{edge}, cert: true, getErr: context.DeadlineExceeded, want: "cloudflare-error", message: "in time"},
	} {
		t.Run(test.name, func(t *testing.T) {
			probe := domainProbe{
				lookup: func(_ context.Context, host string) ([]netip.Addr, error) {
					addresses := test.addresses
					if host == "cname.apps.example.test" {
						if test.unknownServer {
							return nil, context.DeadlineExceeded
						}
						addresses = []string{server}
					}
					if len(addresses) == 0 {
						return nil, &net.DNSError{IsNotFound: true}
					}
					var found []netip.Addr
					for _, address := range addresses {
						found = append(found, netip.MustParseAddr(address))
					}
					return found, nil
				},
				certificate: func(context.Context, string) certificate { return certificate{Valid: test.cert} },
				get: func(_ context.Context, _ string, address netip.Addr) (int, string, error) {
					if address.String() != edge {
						t.Errorf("asked %s", address)
					}
					return test.status, test.location, test.getErr
				},
				local: func() []netip.Addr { return nil },
			}
			st := authState()
			a := st.Apps["one"]
			a.Domains, a.CloudflareOnly = []string{"shop.my.test"}, test.cloudflare
			st.Apps["one"] = a
			view, err := service{probe: &probe}.checkDomains(context.Background(), &st, "one")
			if err != nil {
				t.Fatal(err)
			}
			got := view.Domains[0]
			if got.Status != test.want || got.Ready != (test.want == "ready") || !strings.Contains(got.Message, test.message) {
				t.Fatalf("got %+v, want %s containing %q", got, test.want, test.message)
			}
		})
	}
}

func domainService(t *testing.T) (service, string, string) {
	t.Helper()
	s, _ := reliabilityService(t)
	s.probe = &domainProbe{
		lookup:      func(context.Context, string) ([]netip.Addr, error) { return nil, &net.DNSError{IsNotFound: true} },
		certificate: func(context.Context, string) certificate { return certificate{} },
		local:       func() []netip.Addr { return nil },
	}
	var token, session string
	if err := s.store.access(func(st *state) error {
		st.Config = config{BaseDomain: "apps.example.test", Admin: "admin", TLS: true}
		st.Apps["shop"] = app{Subdomain: "shop"}
		for _, name := range []string{"domains", "logs"} {
			st.Apps[name] = app{Subdomain: name}
		}
		_, session = issue(st, "panel", true)
		_, token = issue(st, "agent", false)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	return s, token, session
}

func TestMcpDomains(t *testing.T) {
	s, token, _ := domainService(t)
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
	for _, step := range []struct {
		name string
		args map[string]any
		want string
	}{
		{"configure_app_domains", map[string]any{"name": "shop", "add": "shop.my.test", "cloudflareOnly": true}, `"status":"dns-missing"`},
		{"app_domains", map[string]any{"name": "shop"}, `"domain":"shop.my.test"`},
		{"configure_app_domains", map[string]any{"name": "shop", "remove": "shop.my.test"}, `"domains":[]`},
	} {
		result, err := client.CallTool(ctx, &mcp.CallToolParams{Name: step.name, Arguments: step.args})
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(result.StructuredContent)
		if err != nil || result.IsError || !strings.Contains(string(raw), step.want) || !strings.Contains(string(raw), `"cloudflareOnly":true`) {
			t.Fatalf("%s: %s %v %v", step.name, raw, result.Content, err)
		}
	}
	if err := s.store.access(func(st *state) error { st.Tokens = nil; return s.store.save(st) }); err != nil {
		t.Fatal(err)
	}
	refused, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "configure_app_domains", Arguments: map[string]any{"name": "shop", "add": "another.my.test"}})
	if err != nil || !refused.IsError {
		t.Fatalf("domain change after revocation: %v, %v", refused, err)
	}
}

func TestDeployTokenManagesDomains(t *testing.T) {
	s, token, session := domainService(t)
	h := s.handler()
	call := func(method, path, body, bearer string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, "https://admin.apps.example.test"+appPath+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+bearer)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, want, w.Body)
		}
		return w.Body.String()
	}
	for _, name := range []string{"domains", "logs"} {
		if got := call(http.MethodGet, "/"+name, "", token, 200); !strings.Contains(got, `"app":{`) || !strings.Contains(got, `"name":"`+name+`"`) {
			t.Errorf("expected app details for %s: %s", name, got)
		}
	}
	const add = `{"action":"add-domain","domain":"shop.my.test"}`
	call(http.MethodPost, "/shop/actions", add, "p0s_wrong", 401)
	call(http.MethodGet, "/shop/domains", "", "p0s_wrong", 401)
	call(http.MethodPost, "/shop/actions", add, token, 200)
	if got := call(http.MethodGet, "/shop/domains", "", token, 200); !strings.Contains(got, `"target":"cname.apps.example.test"`) || !strings.Contains(got, `"status":"dns-missing"`) {
		t.Fatal(got)
	}
	call(http.MethodPost, "/shop/actions", `{"action":"remove-domain","domain":"shop.my.test"}`, token, 200)
	if got := call(http.MethodGet, "/shop/domains", "", token, 200); !strings.Contains(got, `"domains":[]`) {
		t.Fatal(got)
	}
	call(http.MethodPost, "/shop/actions", `{"action":"cloudflare-only","cloudflareOnly":true}`, token, 200)
	call(http.MethodPost, "/shop/actions", `{"action":"cloudflare-only","cloudflareOnly":false}`, token, 400)
	if got := call(http.MethodGet, "/shop/domains", "", token, 200); !strings.Contains(got, `"cloudflareOnly":true`) {
		t.Fatal(got)
	}
	const origin = "https://admin.apps.example.test"
	r := httptest.NewRequest(http.MethodPost, origin+appPath+"/shop/actions", strings.NewReader(`{"action":"cloudflare-only","cloudflareOnly":false}`))
	r.AddCookie(&http.Cookie{Name: cookieName, Value: session})
	r.Header.Set("Origin", origin)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(call(http.MethodGet, "/shop/domains", "", token, 200), `"cloudflareOnly":false`) {
		t.Fatalf("signed-in panel could not disable Require Cloudflare: %d %s", w.Code, w.Body)
	}
	call(http.MethodGet, "/gone/domains", "", token, 404)
}
