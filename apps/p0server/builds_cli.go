package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"text/tabwriter"
	"time"
)

// Decode only the fields safe to print. Both output and error can contain app logs.
type savedBuildSummary struct {
	Name            string    `json:"name"`
	Image           string    `json:"image"`
	State           string    `json:"state"`
	FailedStage     string    `json:"failedStage,omitempty"`
	HTTPSUnverified bool      `json:"httpsUnverified,omitempty"`
	At              time.Time `json:"at"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

func validBuildState(state string) bool {
	switch state {
	case "queued", "building", "deploying", "ready", "failed":
		return true
	}
	return false
}

func (row savedBuildSummary) valid(filename string) bool {
	return appPattern.MatchString(row.Name) && imagePattern.MatchString(row.Image) &&
		strings.HasPrefix(row.Image, builtImagePrefix+row.Name+":") && filename == digest(row.Image)+".json" &&
		validBuildState(row.State) &&
		(row.FailedStage == "" || validBuildState(row.FailedStage))
}

func (s store) buildsCLI(args []string, out io.Writer) error {
	const usage = "p0s builds [--app NAME] [--state STATE] [--limit N] [--json]"
	flags := flag.NewFlagSet("p0s builds", flag.ContinueOnError)
	var name, state string
	flags.Func("app", "show only this app", func(value string) error {
		if !appPattern.MatchString(value) {
			return errors.New("invalid app name")
		}
		name = value
		return nil
	})
	flags.Func("state", "queued, building, deploying, ready or failed", func(value string) error {
		if !validBuildState(value) {
			return errors.New("expected queued, building, deploying, ready or failed")
		}
		state = value
		return nil
	})
	limit := flags.Int("limit", keptBuilds, "maximum number of matching builds")
	asJSON := flags.Bool("json", false, "print a JSON array")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage:", usage)
		fmt.Fprintln(flags.Output(), "Show saved builds newest first, without logs or live checks.")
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
	if err := checkDataOwner(s.dir, os.Geteuid()); err != nil {
		return err
	}

	rows, err := s.savedBuilds(name, state)
	if err != nil {
		return err
	}
	rows = rows[:min(*limit, len(rows))]
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err := fmt.Fprintln(out, "No matching builds.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "QUEUED (UTC)\tAPP\tSTATE\tIMAGE")
	for _, row := range rows {
		status := row.State
		if row.State == "failed" && row.FailedStage != "" {
			status += " (" + row.FailedStage + ")"
		} else if row.HTTPSUnverified {
			status += " (HTTPS unverified)"
		}
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", row.At.UTC().Format(time.RFC3339), row.Name, status, row.Image)
	}
	return table.Flush()
}

// builds.initialize is daemon recovery. It removes uploads and rewrites unfinished builds.
func (s store) savedBuilds(name, state string) ([]savedBuildSummary, error) {
	dir := filepath.Join(s.dir, "builds")
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	rows := make([]savedBuildSummary, 0, len(entries))
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if errors.Is(err, os.ErrNotExist) {
			continue // The daemon can trim old builds during the listing.
		}
		if err != nil {
			return nil, err
		}
		var row savedBuildSummary
		if json.Unmarshal(data, &row) != nil || !row.valid(entry.Name()) {
			fmt.Fprintf(os.Stderr, "p0s: skipping invalid build record %q\n", entry.Name())
			continue
		}
		if (name == "" || row.Name == name) && (state == "" || row.State == state) {
			rows = append(rows, row)
		}
	}
	slices.SortStableFunc(rows, func(a, b savedBuildSummary) int { return b.At.Compare(a.At) })
	return rows, nil
}
