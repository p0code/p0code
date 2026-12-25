package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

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
