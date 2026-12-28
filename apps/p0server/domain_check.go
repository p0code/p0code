package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type domainCheck struct {
	Domain string `json:"domain"`
	Ready  bool   `json:"ready"`
	// ready, dns-missing, dns-error, dns-elsewhere, certificate-pending, not-proxied or cloudflare-error.
	Status    string   `json:"status"`
	Proxied   bool     `json:"proxied"` // Resolves to Cloudflare, which hides the record's target.
	Addresses []string `json:"addresses"`
	Message   string   `json:"message"`
}

type domainsView struct {
	Target         string        `json:"target"` // The CNAME value custom domains use.
	CloudflareOnly bool          `json:"cloudflareOnly"`
	Domains        []domainCheck `json:"domains"`
}

// The network a check looks at; tests replace it.
type domainProbe struct {
	lookup      func(ctx context.Context, host string) ([]netip.Addr, error)
	certificate func(ctx context.Context, host string) certificate
	// Requests https://host/ from one address and returns the status and Location.
	get   func(ctx context.Context, host string, address netip.Addr) (int, string, error)
	local func() []netip.Addr
}

var publicProbe = domainProbe{
	lookup: func(ctx context.Context, host string) ([]netip.Addr, error) {
		// The trailing dot keeps the resolver from trying the machine's search domains.
		return (&net.Resolver{PreferGo: true}).LookupNetIP(ctx, "ip", host+".")
	},
	certificate: func(ctx context.Context, host string) certificate {
		return checkCertificate(ctx, "127.0.0.1:443", host)
	},
	get: func(ctx context.Context, host string, address netip.Addr) (int, string, error) {
		transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, network, netip.AddrPortFrom(address, 443).String())
		}}
		client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		r, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+host+"/", nil)
		if err != nil {
			return 0, "", err
		}
		response, err := client.Do(r)
		if err != nil {
			return 0, "", err
		}
		_ = response.Body.Close()
		return response.StatusCode, response.Header.Get("Location"), nil
	},
	local: func() []netip.Addr {
		var found []netip.Addr
		addresses, _ := net.InterfaceAddrs()
		for _, address := range addresses {
			if prefix, err := netip.ParsePrefix(address.String()); err == nil && prefix.Addr().IsGlobalUnicast() && !prefix.Addr().IsPrivate() {
				found = append(found, prefix.Addr())
			}
		}
		return found
	},
}

var cloudflareNetworks = func() []netip.Prefix {
	var networks []netip.Prefix
	for _, network := range strings.Fields(cloudflareRanges) {
		networks = append(networks, netip.MustParsePrefix(network))
	}
	return networks
}()

func fromCloudflare(address netip.Addr) bool {
	for _, network := range cloudflareNetworks {
		if network.Contains(address) {
			return true
		}
	}
	return false
}

func (p domainProbe) check(ctx context.Context, domain, target string, server map[netip.Addr]bool, cloudflareOnly bool) domainCheck {
	c := domainCheck{Domain: domain, Addresses: []string{}}
	result := func(status, format string, args ...any) domainCheck {
		c.Status, c.Ready, c.Message = status, status == "ready", fmt.Sprintf(format, args...)
		return c
	}
	found, err := p.lookup(ctx, domain)
	var missing *net.DNSError
	if errors.As(err, &missing) && missing.IsNotFound || err == nil && len(found) == 0 {
		return result("dns-missing", "No DNS record found. Add a CNAME from %s to %s, then check again. New records can take a few minutes to appear.", domain, target)
	}
	if err != nil {
		return result("dns-error", "The DNS lookup for %s failed. Check again in a minute.", domain)
	}
	var direct, elsewhere []string
	var edge netip.Addr
	for _, address := range found {
		address = address.Unmap()
		c.Addresses = append(c.Addresses, address.String())
		switch {
		case server[address]:
			direct = append(direct, address.String())
		case fromCloudflare(address):
			// This machine may lack IPv6, and Cloudflare serves the same site on both.
			if !edge.IsValid() || address.Is4() {
				edge = address
			}
		default:
			elsewhere = append(elsewhere, address.String())
		}
	}
	c.Proxied = edge.IsValid()
	if len(elsewhere) > 0 {
		if len(server) == 0 {
			return result("dns-error", "Could not determine this server's address. Check that %s resolves to the server, then check again.", target)
		}
		return result("dns-elsewhere", "%s points to %s, not this server. Point a CNAME at %s and remove other A or AAAA records for the name.", domain, strings.Join(elsewhere, ", "), target)
	}
	cert := p.certificate(ctx, domain)
	if !c.Proxied {
		if !cert.Valid {
			return result("certificate-pending", "DNS points to this server. HTTPS is not ready yet: Caddy keeps retrying, so check again in a few minutes. If it stays like this, open ports 80 and 443.")
		}
	} else {
		status, location, err := p.get(ctx, domain, edge)
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			return result("cloudflare-error", "Cloudflare did not answer for %s in time. In Cloudflare, check that the record points to %s. Port 443 on this server must be open.", domain, target)
		case err != nil:
			return result("cloudflare-error", "Could not open a secure connection to Cloudflare for %s. A new domain can take a few minutes to get its Cloudflare certificate. Names more than one level deep need an extra certificate in Cloudflare.", domain)
		// Caddy's own HTTP redirect came back over HTTPS, so Cloudflare asked over HTTP.
		case status == http.StatusPermanentRedirect && location == "https://"+domain+"/":
			return result("cloudflare-error", "Cloudflare connects to this server without HTTPS, so visitors get a redirect loop. Set Cloudflare's SSL/TLS mode to Full (strict).")
		case (status == 525 || status == 526) && !cert.Valid:
			return result("certificate-pending", "Cloudflare answers with error %d because this server has no certificate for the name yet. Caddy keeps retrying, so check again in a few minutes. If it stays like this, check Caddy's logs and the origin TLS settings.", status)
		case status >= 520 && status <= 530:
			return result("cloudflare-error", "Cloudflare answers with error %d. In Cloudflare, check that the record points to %s and SSL/TLS mode is Full (strict). Port 443 on this server must be open.", status, target)
		case !cert.Valid:
			return result("dns-elsewhere", "Cloudflare answers for %s, but this server has no certificate for it, so the record probably points somewhere else. In Cloudflare, point the CNAME at %s.", domain, target)
		}
	}
	if cloudflareOnly && len(direct) > 0 {
		return result("not-proxied", "HTTPS works, but this app requires Cloudflare and the record is not proxied, so visitors get a 403. Turn on Cloudflare's proxy (orange cloud) for the name.")
	}
	if c.Proxied {
		return result("ready", "Works over HTTPS through Cloudflare.")
	}
	return result("ready", "DNS points to this server and HTTPS works.")
}

func (s service) checkDomains(ctx context.Context, st *state, name string) (domainsView, error) {
	a, ok := st.Apps[name]
	if !ok {
		return domainsView{}, errMissing
	}
	view := domainsView{CloudflareOnly: a.CloudflareOnly, Domains: make([]domainCheck, len(a.Domains))}
	if st.Config.BaseDomain == "" {
		return view, nil
	}
	view.Target = cnameLabel + "." + st.Config.BaseDomain
	if len(a.Domains) == 0 {
		return view, nil
	}
	probe := publicProbe
	if s.probe != nil {
		probe = *s.probe
	}
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	server := map[netip.Addr]bool{}
	// A lookup failure leaves the set to this machine's own public addresses.
	resolved, _ := probe.lookup(ctx, view.Target)
	for _, address := range append(resolved, probe.local()...) {
		if address = address.Unmap(); !fromCloudflare(address) {
			server[address] = true
		}
	}
	var wait sync.WaitGroup
	slots := make(chan struct{}, 8)
	for i, domain := range a.Domains {
		wait.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			view.Domains[i] = probe.check(ctx, domain, view.Target, server, a.CloudflareOnly)
		})
	}
	wait.Wait()
	return view, nil
}

func (s service) domainTools(server *mcp.Server) {
	mcp.AddTool(server, &mcp.Tool{
		Name:        "app_domains",
		Description: "Check an app's custom domains now: whether DNS points here and HTTPS works, and what to fix when not. target is the CNAME value a new domain needs.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, in mcpAppInput) (*mcp.CallToolResult, domainsView, error) {
		st, err := s.store.read()
		if err != nil {
			return nil, domainsView{}, err
		}
		v, err := s.checkDomains(ctx, &st, in.Name)
		return nil, v, err
	})
	mcp.AddTool(server, &mcp.Tool{
		Name:        "configure_app_domains",
		Description: "Add or remove an app's custom domain, or require Cloudflare for all of them, then check them. DNS itself stays with the user: tell them the record from message. A new certificate can take minutes; recheck with app_domains.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in domainsInput) (*mcp.CallToolResult, domainsView, error) {
		ctx, cancel := context.WithTimeout(ctx, time.Minute)
		defer cancel()
		var changed state
		if err := s.mcpAccess(req, func(st *state) error {
			if err := s.setDomains(ctx, st, in, false); err != nil {
				return err
			}
			changed = *st
			return nil
		}); err != nil {
			return nil, domainsView{}, err
		}
		v, err := s.checkDomains(ctx, &changed, in.Name)
		return nil, v, err
	})
}
