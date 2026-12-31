package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"text/tabwriter"
)

func (s service) storageCLI(args []string, out io.Writer) error {
	const usage = "p0s storage [--app NAME] [--json]"
	flags := flag.NewFlagSet("p0s storage", flag.ContinueOnError)
	var appName string
	flags.Func("app", "show only folders for the app with this `name`", func(name string) error {
		if !appPattern.MatchString(name) {
			return errors.New("invalid app name")
		}
		appName = name
		return nil
	})
	asJSON := flags.Bool("json", false, "print a JSON array with app, path and volume fields")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "List saved app folders and volumes without contacting Docker.")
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
	var names []string
	if appName == "" {
		names = sortedNames(st.Apps)
	} else {
		if _, ok := st.Apps[appName]; !ok {
			return fmt.Errorf("app %q not found", appName)
		}
		names = []string{appName}
	}

	type mount struct {
		App string `json:"app"`
		storageView
	}
	rows := make([]mount, 0)
	for _, name := range names {
		for _, path := range st.Apps[name].Storage {
			rows = append(rows, mount{name, storageView{path, volumeName(s.store.dir, name, path)}})
		}
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err := fmt.Fprintln(out, "No saved storage folders.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "APP\tPATH\tVOLUME")
	for _, row := range rows {
		fmt.Fprintf(table, "%s\t%s\t%s\n", row.App, row.Path, row.Volume)
	}
	return table.Flush()
}
