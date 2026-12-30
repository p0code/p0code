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
)

func (s store) envKeysCLI(args []string, out io.Writer) error {
	const usage = "p0s env-keys [--json] APP [OTHER_APP]"
	flags := flag.NewFlagSet("p0s env-keys", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "print a JSON object mapping each app to its listed names")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "List saved environment variable names. With two apps, show only names unique to each.")
		fmt.Fprintln(flags.Output(), "Values are never compared or printed. Image defaults and injected variables are excluded.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() < 1 || flags.NArg() > 2 {
		return errors.New("usage: " + usage)
	}
	for _, name := range flags.Args() {
		if !appPattern.MatchString(name) {
			return errors.New("invalid app name")
		}
	}
	if flags.NArg() == 2 && flags.Arg(0) == flags.Arg(1) {
		return errors.New("choose two different apps to compare")
	}
	if err := checkDataOwner(s.dir, os.Geteuid()); err != nil {
		return err
	}
	st, err := s.read()
	if err != nil {
		return err
	}
	result := make(map[string][]string)
	for i, name := range flags.Args() {
		a, ok := st.Apps[name]
		if !ok {
			return fmt.Errorf("%s: %w", name, errMissing)
		}
		var other map[string]string
		if flags.NArg() == 2 {
			other = st.Apps[flags.Arg(1-i)].Current.Env
		}
		keys := make([]string, 0, len(a.Current.Env))
		for key := range a.Current.Env {
			if !envPattern.MatchString(key) {
				return fmt.Errorf("%s: invalid saved variable name", name)
			}
			if _, shared := other[key]; !shared {
				keys = append(keys, key)
			}
		}
		slices.Sort(keys)
		result[name] = keys
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(result)
	}
	if flags.NArg() == 1 {
		names := strings.Join(result[flags.Arg(0)], "\n")
		if names == "" {
			names = "No saved environment variables."
		}
		_, err = fmt.Fprintln(out, names)
		return err
	}
	for _, name := range flags.Args() {
		names := strings.Join(result[name], ", ")
		if names == "" {
			names = "(none)"
		}
		if _, err := fmt.Fprintf(out, "Only in %s: %s\n", name, names); err != nil {
			return err
		}
	}
	return nil
}
