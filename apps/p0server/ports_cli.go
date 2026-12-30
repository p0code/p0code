package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"strconv"
	"text/tabwriter"
)

func (s service) portsCLI(args []string, out io.Writer) error {
	const usage = "p0s ports [--host-port PORT] [--json]"
	flags := flag.NewFlagSet("p0s ports", flag.ContinueOnError)
	var host int
	flags.Func("host-port", "show only this server port", func(value string) error {
		port, err := strconv.ParseUint(value, 10, 16)
		if err != nil || port == 0 {
			return errors.New("expected a port from 1 to 65535")
		}
		host = int(port)
		return nil
	})
	asJSON := flags.Bool("json", false, "print a JSON array")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "Show saved public mappings and fixed loopback ports for current and rollback revisions.")
		fmt.Fprintln(flags.Output(), "This does not check live listeners or automatically assigned ports.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("usage: " + usage)
	}
	if err := checkDataOwner(s.store.dir, os.Geteuid()); err != nil {
		return err
	}
	st, err := s.store.read()
	if err != nil {
		return err
	}

	rows := st.savedPorts(host)
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err = fmt.Fprintln(out, "No matching saved public or fixed loopback ports.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "HOST PORT\tAPP\tSCOPE\tSOURCE\tCONTAINER PORT")
	for _, row := range rows {
		container := "-"
		if row.ContainerPort != 0 {
			container = strconv.Itoa(row.ContainerPort)
		}
		fmt.Fprintf(table, "%d\t%s\t%s\t%s\t%s\n", row.HostPort, row.App, row.Scope, row.Source, container)
	}
	return table.Flush()
}

type savedPort struct {
	HostPort      int    `json:"hostPort"`
	App           string `json:"app"`
	Scope         string `json:"scope"`
	Source        string `json:"source"`
	ContainerPort int    `json:"containerPort,omitempty"`
}

func (st *state) savedPorts(host int) []savedPort {
	rows := []savedPort{}
	for _, name := range sortedNames(st.Apps) {
		a := st.Apps[name]
		add := func(port, container int, scope, source string) {
			if port != 0 && (host == 0 || host == port) {
				rows = append(rows, savedPort{port, name, scope, source, container})
			}
		}
		for _, p := range a.PublicPorts {
			add(p.Host, p.Container, "public", "app")
		}
		add(a.Current.HostPort, a.Current.Port, "loopback", "current")
		if prev := a.Previous; prev != nil {
			add(prev.HostPort, prev.Port, "loopback", "rollback")
		}
	}
	slices.SortStableFunc(rows, func(a, b savedPort) int { return cmp.Compare(a.HostPort, b.HostPort) })
	return rows
}
