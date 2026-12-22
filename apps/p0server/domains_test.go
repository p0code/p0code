package main

import (
	"context"
	"strings"
	"testing"
)

func TestCustomDomainRoutes(t *testing.T) {
	st := authState()
	st.Provider.Issuer = "https://id.example.test"
	for _, bad := range []string{"https://my.test", "*.my.test", "bad.test:123", "bad.test\n}", "127.0.0.1", "admin.apps.example.test", "apps.example.test", "two.apps.example.test", "one.apps.example.test"} {
		if st.changeDomain("one", bad, true) == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	if err := st.changeDomain("one", " Shop.My.Test. ", true); err != nil {
		t.Fatal(err)
	}
	if st.changeDomain("two", "shop.my.test", true) == nil {
		t.Fatal("domain reused")
	}
	a := st.Apps["one"]
	a.ID = strings.Repeat("a", 64)
	a.Current.Port = 80
	st.Apps["one"] = a
	s := service{docker: docker{run: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return []byte(`[{"Id":"` + a.ID + `","State":{"Status":"running"},"Config":{"Labels":{"dev.p0code.deploy.app":"one"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"32000"}]}}}]`), nil
	}}}
	routes := string(s.snippet(context.Background(), &st, ""))
	for _, want := range []string{"one.apps.example.test, shop.my.test {", "redir https://shop.my.test{uri} 308", "forward_auth", "reverse_proxy 127.0.0.1:32000"} {
		if !strings.Contains(routes, want) {
			t.Fatalf("missing %q in %s", want, routes)
		}
	}
	const url = "https://shop.my.test"
	if dest, ok := st.destination("one", url); !ok || dest.url != url {
		t.Fatal("wrong login destination")
	}
	if _, ok := st.destination("two", url); ok {
		t.Fatal("cross-app sign-in")
	}
	st.Config.TLS = false
	if st.validateDomains() == nil {
		t.Fatal("allowed downgrade")
	}
	st.Config.TLS = true
	if err := st.changeDomain("one", "shop.my.test", false); err != nil {
		t.Fatal(err)
	}
	if _, ok := st.destination("one", url); ok || st.Apps["one"].SignInKey == a.SignInKey {
		t.Fatal("stale login")
	}
	if strings.Contains(string(s.snippet(context.Background(), &st, "")), "shop.my.test") {
		t.Fatal("stale route")
	}
}
