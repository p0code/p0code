package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var (
	errNoContainer = errors.New("container not found")
	shortOrFullID  = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
)

type containerView struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Image       string   `json:"image"`
	State       string   `json:"state"`
	Status      string   `json:"status"`
	Ports       string   `json:"ports"`
	App         string   `json:"app"`
	CPUPercent  *float64 `json:"cpuPercent"`
	MemoryBytes *int64   `json:"memoryBytes"`
}

func jsonLines[T any](out []byte) []T {
	var all []T
	for line := range strings.Lines(string(out)) {
		var value T
		// stderr shares the stream, so skip anything that is not a record.
		if json.Unmarshal([]byte(line), &value) == nil {
			all = append(all, value)
		}
	}
	return all
}

func (d docker) list(ctx context.Context) ([]containerView, error) {
	out, err := d.call(ctx, "ps", "--all", "--no-trunc", "--format", "{{json .}}")
	if err != nil {
		return nil, err
	}
	rows := jsonLines[struct{ ID, Names, Image, State, Status, Ports, Labels string }](out)
	type usage struct{ ID, CPUPerc, MemUsage string }
	stats := map[string]usage{}
	if out, err := d.call(ctx, "stats", "--no-stream", "--no-trunc", "--format", "{{json .}}"); err == nil {
		for _, u := range jsonLines[usage](out) {
			stats[u.ID] = u
		}
	}
	result := make([]containerView, 0, len(rows))
	for _, row := range rows {
		v := containerView{ID: row.ID, Name: row.Names, Image: row.Image, State: row.State, Status: row.Status, Ports: row.Ports}
		for label := range strings.SplitSeq(row.Labels, ",") {
			if name, ok := strings.CutPrefix(label, labelPrefix+"app="); ok {
				v.App = name
			}
		}
		if u, ok := stats[row.ID]; ok && row.State == "running" {
			cpu, _ := strconv.ParseFloat(strings.TrimSuffix(u.CPUPerc, "%"), 64)
			used, _, _ := strings.Cut(u.MemUsage, "/")
			memory := size(used)
			v.CPUPercent, v.MemoryBytes = &cpu, &memory
		}
		result = append(result, v)
	}
	slices.SortFunc(result, func(a, b containerView) int { return strings.Compare(a.Name, b.Name) })
	return result, nil
}

// Resolves an ID from the portal to a container that exists.
func (d docker) find(ctx context.Context, id string) (container, error) {
	if !shortOrFullID.MatchString(id) {
		return container{}, errNoContainer
	}
	out, err := d.call(ctx, "container", "inspect", "--", id)
	var all []container
	if err != nil || json.Unmarshal(out, &all) != nil || len(all) != 1 || !strings.HasPrefix(all[0].ID, id) {
		return container{}, errNoContainer
	}
	return all[0], nil
}

type logView struct {
	Lines     []string `json:"lines"`
	Truncated bool     `json:"truncated"`
}

func (d docker) logs(ctx context.Context, id string, lines int) (logView, error) {
	data, err := d.call(ctx, "logs", "--timestamps", "--tail", strconv.Itoa(lines), "--", id)
	if err != nil {
		return logView{}, err
	}
	const maxBytes = 128 << 10
	view := logView{Lines: []string{}, Truncated: len(data) > maxBytes}
	if view.Truncated {
		data = data[len(data)-maxBytes:]
	}
	if len(data) > 0 {
		view.Lines = strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	}
	if len(view.Lines) > lines {
		view.Lines, view.Truncated = view.Lines[len(view.Lines)-lines:], true
	}
	return view, nil
}
