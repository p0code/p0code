package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
)

type certificate struct {
	Valid   bool       `json:"valid"`
	Expires *time.Time `json:"expires"`
	Issuer  string     `json:"issuer"`
	Message string     `json:"message"`
}

type site struct {
	Host   string       `json:"host"`
	HTTPS  bool         `json:"https"`
	Serves []string     `json:"serves"`
	Owner  string       `json:"owner"` // "portal", an app name, or "" for the operator's own
	Cert   *certificate `json:"certificate"`
}

type caddyRoute struct {
	Match []struct {
		Host []string `json:"host"`
	} `json:"match"`
	Handle []caddyHandler `json:"handle"`
}

type caddyHandler struct {
	Handler   string `json:"handler"`
	Root      string `json:"root"`
	Upstreams []struct {
		Dial string `json:"dial"`
	} `json:"upstreams"`
	Routes  []caddyRoute `json:"routes"`
	Headers struct {
		Location []string `json:"Location"`
	} `json:"headers"`
	StatusCode any `json:"status_code"`
}

// Describes what a handler tree does, in the order Caddy would try it.
func serves(handlers []caddyHandler, add func(string)) {
	for _, h := range handlers {
		switch h.Handler {
		case "reverse_proxy":
			for _, u := range h.Upstreams {
				add("Proxy to " + u.Dial)
			}
		case "vars":
			if h.Root != "" {
				add("Files from " + h.Root)
			}
		case "static_response":
			if len(h.Headers.Location) > 0 {
				add("Redirect")
			} else {
				add("Fixed response")
			}
		}
		for _, route := range h.Routes {
			serves(route.Handle, add)
		}
	}
}

func parseSites(adapted []byte) ([]site, error) {
	var config struct {
		Apps struct {
			HTTP struct {
				Servers map[string]struct {
					Listen []string     `json:"listen"`
					Routes []caddyRoute `json:"routes"`
				} `json:"servers"`
			} `json:"http"`
		} `json:"apps"`
	}
	if err := json.Unmarshal(adapted, &config); err != nil {
		return nil, errors.New("could not read the Caddy config")
	}
	found := map[string]*site{}
	for _, server := range config.Apps.HTTP.Servers {
		plain := !slices.ContainsFunc(server.Listen, func(address string) bool { return !strings.HasSuffix(address, ":80") })
		for _, route := range server.Routes {
			for _, matcher := range route.Match {
				for _, host := range matcher.Host {
					s := found[host]
					if s == nil {
						s = &site{Host: host, Serves: []string{}}
						found[host] = s
					}
					// The HTTP redirect half of a name says nothing about what it serves.
					if plain && s.HTTPS {
						continue
					}
					if !plain && !s.HTTPS {
						s.HTTPS, s.Serves = true, []string{}
					}
					serves(route.Handle, func(text string) {
						if !slices.Contains(s.Serves, text) {
							s.Serves = append(s.Serves, text)
						}
					})
				}
			}
		}
	}
	result := make([]site, 0, len(found))
	for _, s := range found {
		result = append(result, *s)
	}
	slices.SortFunc(result, func(a, b site) int { return strings.Compare(a.Host, b.Host) })
	return result, nil
}

// Asks the local Caddy which certificate it presents for a name.
func checkCertificate(ctx context.Context, address, host string) certificate {
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 3 * time.Second}, Config: &tls.Config{ServerName: host}}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return certificate{Message: err.Error()}
	}
	defer conn.Close()
	leaf := conn.(*tls.Conn).ConnectionState().PeerCertificates[0]
	issuer := leaf.Issuer.CommonName
	if len(leaf.Issuer.Organization) > 0 {
		issuer = leaf.Issuer.Organization[0]
	}
	return certificate{Valid: true, Expires: &leaf.NotAfter, Issuer: issuer}
}

func (s service) sites(ctx context.Context, st state) ([]site, error) {
	out, err := s.run(ctx, "caddy", "adapt", "--config", st.CaddyConfig, "--adapter", "caddyfile")
	if err != nil {
		return nil, errors.New("caddy adapt failed")
	}
	all, err := parseSites(out)
	if err != nil {
		return nil, err
	}
	// Leave room in the portal request budget even with many unreachable hosts.
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var wait sync.WaitGroup
	slots := make(chan struct{}, 8)
	for i := range all {
		entry := &all[i]
		if st.Config.Admin != "" && entry.Host == st.Config.Admin+"."+st.Config.BaseDomain {
			entry.Owner = "portal"
		}
		for name, a := range st.Apps {
			if entry.Host == a.Subdomain+"."+st.Config.BaseDomain || slices.Contains(a.Domains, entry.Host) {
				entry.Owner = name
			}
		}
		if !entry.HTTPS || strings.Contains(entry.Host, "*") {
			continue
		}
		wait.Go(func() {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				entry.Cert = &certificate{Message: "Certificate check timed out. Retry to check this host."}
				return
			}
			defer func() { <-slots }()
			cert := checkCertificate(ctx, "127.0.0.1:443", entry.Host)
			entry.Cert = &cert
		})
	}
	wait.Wait()
	return all, nil
}
