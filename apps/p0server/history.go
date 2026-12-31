package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"text/tabwriter"
	"time"
)

func (s service) historyCLI(args []string, out io.Writer) error {
	const usage = "p0s history [--app NAME] [--action ACTION] [--limit N] [--json]"
	flags := flag.NewFlagSet("p0s history", flag.ContinueOnError)
	appName := flags.String("app", "", "show only this app")
	action := flags.String("action", "", "show only this action, such as deploy or rollback")
	limit := flags.Int("limit", 20, "maximum number of matching changes")
	asJSON := flags.Bool("json", false, "print a JSON array")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "Show saved changes, newest first. Each existing app keeps up to 20 changes.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("usage: " + usage)
	}
	if *limit < 1 {
		return errors.New("--limit must be positive")
	}
	if err := checkDataOwner(s.store.dir, os.Geteuid()); err != nil {
		return err
	}
	st, err := s.store.read()
	if err != nil {
		return err
	}
	var names []string
	if *appName == "" {
		names = sortedNames(st.Apps)
	} else {
		if _, ok := st.Apps[*appName]; !ok {
			return fmt.Errorf("app %q not found", *appName)
		}
		names = []string{*appName}
	}

	type change struct {
		App string `json:"app"`
		event
	}
	rows := make([]change, 0)
	for _, name := range names {
		for _, entry := range slices.Backward(st.Apps[name].History) {
			if *action == "" || entry.Action == *action {
				rows = append(rows, change{App: name, event: entry})
			}
		}
	}
	slices.SortStableFunc(rows, func(a, b change) int { return b.At.Compare(a.At) })
	rows = rows[:min(*limit, len(rows))]
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err := fmt.Fprintln(out, "No matching app changes.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "TIME\tAPP\tACTION\tIMAGE")
	for _, row := range rows {
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", row.At.UTC().Format(time.RFC3339), row.App, row.Action, row.Image)
	}
	return table.Flush()
}
