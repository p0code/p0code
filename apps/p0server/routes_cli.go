package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
)

func (s service) routesCLI(args []string, out io.Writer) error {
	const usage = "p0s routes [--json] [HOSTNAME]"
	flags := flag.NewFlagSet("p0s routes", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "print a JSON array")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "List saved panel and app routes, optionally matching one exact hostname.")
		fmt.Fprintln(flags.Output(), "This does not check live DNS, TLS or Caddy configuration.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 1 {
		return errors.New("usage: " + usage)
	}
	host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(flags.Arg(0))), ".")
	if flags.NArg() == 1 && !validHostname(host) {
		return errors.New("expected a hostname such as shop.example.org without a scheme, port or path")
	}
	if err := checkDataOwner(s.store.dir, os.Geteuid()); err != nil {
		return err
	}
	st, err := s.store.read()
	if err != nil {
		return err
	}
	rows := st.savedRoutes(host)
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err := fmt.Fprintln(out, "No matching saved routes.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "HOSTNAME\tKIND\tAPP\tSIGN-IN\tCLOUDFLARE ONLY")
	for _, row := range rows {
		name := row.App
		if name == "" {
			name = "-"
		}
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%t\n", row.Hostname, row.Kind, name, row.SignIn, row.CloudflareOnly)
	}
	return table.Flush()
}

type savedRoute struct {
	Hostname       string `json:"hostname"`
	Kind           string `json:"kind"`
	App            string `json:"app,omitempty"`
	SignIn         string `json:"signIn"`
	CloudflareOnly bool   `json:"cloudflareOnly"`
}

func (st *state) savedRoutes(host string) []savedRoute {
	rows := []savedRoute{}
	if st.Config.BaseDomain == "" {
		return rows
	}
	add := func(row savedRoute) {
		if host == "" || row.Hostname == host {
			rows = append(rows, row)
		}
	}
	suffix := "." + st.Config.BaseDomain
	if st.Config.Admin != "" {
		add(savedRoute{Hostname: st.Config.Admin + suffix, Kind: "panel", SignIn: "admin"})
	}
	for name, a := range st.Apps {
		signIn := "off"
		if a.SignInKey != "" {
			signIn = "required"
		}
		add(savedRoute{Hostname: a.Subdomain + suffix, Kind: "generated", App: name, SignIn: signIn})
		for _, domain := range a.Domains {
			add(savedRoute{Hostname: domain, Kind: "custom", App: name, SignIn: signIn, CloudflareOnly: a.CloudflareOnly})
		}
	}
	slices.SortFunc(rows, func(a, b savedRoute) int { return strings.Compare(a.Hostname, b.Hostname) })
	return rows
}
