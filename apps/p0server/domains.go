package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// Custom domains can point their CNAME here whichever app serves them, so no app may take it.
const cnameLabel = "cname"

var errReserved = errors.New("the name cname is reserved as the DNS target for custom domains; choose another")

// https://www.cloudflare.com/ips
const cloudflareRanges = "173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 " +
	"108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 " +
	"104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 " +
	"2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32"

// The generated address may not be proxied by Cloudflare, so only custom domains are limited.
func writeCloudflareOnly(out *strings.Builder, domains []string) {
	fmt.Fprintf(out, "  @not_cloudflare {\n   host %s\n   not remote_ip %s\n  }\n  respond @not_cloudflare 403\n", strings.Join(domains, " "), cloudflareRanges)
}

var errDomainConflict = errors.New("hostname is already assigned to this server or another app")

func (st *state) validateDomains() error {
	used := map[string]bool{st.Config.BaseDomain: true, st.Config.Admin + "." + st.Config.BaseDomain: true}
	for _, a := range st.Apps {
		used[a.Subdomain+"."+st.Config.BaseDomain] = true
	}
	for _, a := range st.Apps {
		for _, domain := range a.Domains {
			if !st.Config.TLS || st.Config.BaseDomain == "" {
				return errors.New("custom domains require a base domain and TLS")
			}
			if !validDomain(domain) || strings.Trim(domain[strings.LastIndexByte(domain, '.')+1:], "0123456789") == "" {
				return errors.New("enter a DNS hostname such as www.example.com without a scheme, port or path")
			}
			if used[domain] {
				return fmt.Errorf("%s: %w", domain, errDomainConflict)
			}
			used[domain] = true
		}
	}
	return nil
}

func (st *state) changeDomain(name, raw string, add bool) error {
	domain := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(raw)), ".")
	a := st.Apps[name]
	original := a
	a.Domains = slices.Clone(a.Domains)
	if add {
		if domain == cnameLabel+"."+st.Config.BaseDomain {
			return errReserved
		}
		a.Domains = append(a.Domains, domain)
		slices.Sort(a.Domains)
	} else {
		i := slices.Index(a.Domains, domain)
		if i < 0 {
			return errors.New("domain is not attached to this app")
		}
		a.Domains = slices.Delete(a.Domains, i, i+1)
		if a.SignInKey != "" {
			a.SignInKey = secret()
		}
	}
	st.Apps[name] = a
	if err := st.validateDomains(); err != nil {
		st.Apps[name] = original
		return err
	}
	return nil
}

type domainsInput struct {
	Name           string  `json:"name" jsonschema:"The app name."`
	Add            *string `json:"add,omitempty" jsonschema:"Hostname to attach, such as www.example.com."`
	Remove         *string `json:"remove,omitempty" jsonschema:"Attached hostname to detach."`
	CloudflareOnly *bool   `json:"cloudflareOnly,omitempty" jsonschema:"true refuses visitors to custom domains who do not come through Cloudflare's proxy. Only the user can turn it off, in the panel."`
}

var errCloudflareOff = errors.New("turn off Require Cloudflare in the signed-in portal")

func (s service) setDomains(ctx context.Context, st *state, in domainsInput, signedIn bool) error {
	if in.CloudflareOnly != nil && !*in.CloudflareOnly && !signedIn {
		return errCloudflareOff
	}
	if _, ok := st.Apps[in.Name]; !ok {
		return errMissing
	}
	if in.Add == nil && in.Remove == nil && in.CloudflareOnly == nil {
		return errors.New("choose a domain to add or remove, or a setting to change")
	}
	if err := st.claimApp(in.Name); err != nil {
		return err
	}
	if in.Remove != nil {
		if err := st.changeDomain(in.Name, *in.Remove, false); err != nil {
			return err
		}
	}
	if in.Add != nil {
		if err := st.changeDomain(in.Name, *in.Add, true); err != nil {
			return err
		}
	}
	if in.CloudflareOnly != nil {
		a := st.Apps[in.Name]
		a.CloudflareOnly = *in.CloudflareOnly
		st.Apps[in.Name] = a
	}
	return s.apply(ctx, st)
}
