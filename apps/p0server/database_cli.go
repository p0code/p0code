package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
)

func (s service) databasesCLI(args []string, out io.Writer) error {
	const usage = "p0s databases [--app NAME] [--json]"
	flags := flag.NewFlagSet("p0s databases", flag.ContinueOnError)
	var appName string
	flags.Func("app", "show only links and approvals for this app name", func(name string) error {
		if !appPattern.MatchString(name) {
			return errors.New("invalid app name")
		}
		appName = name
		return nil
	})
	asJSON := flags.Bool("json", false, "print a JSON array")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "List saved database links and approvals without contacting Docker or the databases.")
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

	rows := st.savedDatabaseAccess(appName)
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		if appName != "" {
			_, err = fmt.Fprintf(out, "No saved database links or approvals for %s.\n", appName)
		} else {
			_, err = fmt.Fprintln(out, "No saved databases.")
		}
		return err
	}
	names := func(apps []string) string { return cmp.Or(strings.Join(apps, ", "), "-") }
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "DATABASE\tENGINE\tKIND\tLINKED\tAPPROVED ONLY")
	for _, row := range rows {
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", row.Name, row.Engine, row.Kind, names(row.LinkedApps), names(row.ApprovedOnly))
	}
	return table.Flush()
}

type databaseAccess struct {
	Name         string   `json:"name"`
	Engine       string   `json:"engine"`
	Kind         string   `json:"kind"`
	LinkedApps   []string `json:"linkedApps"`
	ApprovedOnly []string `json:"approvedOnly"`
}

func (st *state) savedDatabaseAccess(appName string) []databaseAccess {
	rows := make([]databaseAccess, 0, len(st.Databases))
	for _, name := range slices.Sorted(maps.Keys(st.Databases)) {
		db := st.Databases[name]
		row := databaseAccess{Name: name, Engine: db.Engine, Kind: "managed", LinkedApps: []string{}, ApprovedOnly: []string{}}
		if db.external() {
			row.Kind = "external"
		}
		if appName == "" {
			row.LinkedApps = st.linkedApps(name)
		} else if st.Apps[appName].Database == name {
			row.LinkedApps = append(row.LinkedApps, appName)
		}
		for app := range db.Grants {
			if (appName == "" || appName == app) && st.Apps[app].Database != name {
				row.ApprovedOnly = append(row.ApprovedOnly, app)
			}
		}
		if appName != "" && len(row.LinkedApps) == 0 && len(row.ApprovedOnly) == 0 {
			continue
		}
		slices.Sort(row.ApprovedOnly)
		rows = append(rows, row)
	}
	return rows
}
