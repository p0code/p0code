package tui

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
)

const usageDays = 30

type usageMsg struct {
	summary *p0api.UsageSummary
	cost    *p0api.ProjectCost
	err     error
}

// openUsage shows rate limits at once and fills in spend when the server has read it.
func (m *model) openUsage() tea.Cmd {
	m.usage, m.usageCost, m.usageErr = nil, nil, ""
	m.showUsage()
	if m.api == nil {
		return nil
	}
	api, project, thread := *m.api, m.projectID(), m.threadID
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var msg usageMsg
		msg.summary, msg.err = api.UsageSummary(ctx, usageDays, time.Now())
		if project != "" {
			msg.cost, _ = api.ProjectCost(ctx, project, thread)
		}
		return msg
	})
}

func (m *model) showUsage() {
	now := time.Now()
	var items []dialogItem
	heading := func(s string) { items = append(items, dialogItem{title: strings.ToUpper(s)}) }

	heading("Limits")
	limits := 0
	for _, p := range m.config.Providers {
		l := p.UsageLimits
		if l == nil || !p.Enabled {
			continue
		}
		for _, w := range l.Windows {
			left := max(0, 100-w.UsedPercent)
			hint := fmt.Sprintf("%.0f%% left", left)
			if t, err := time.Parse(time.RFC3339Nano, deref(w.ResetsAt)); err == nil && t.After(now) {
				hint += " · resets in " + shortDuration(t.Sub(now))
			}
			items = append(items, dialogItem{title: p.Name() + " · " + w.Label, detail: meter(left, 12), hint: hint})
			limits++
		}
	}
	if limits == 0 {
		items = append(items, dialogItem{title: "No provider reports its limits"})
	}

	if c := m.usageCost; c != nil {
		heading("Spent so far")
		if t := c.Thread; t != nil {
			items = append(items, dialogItem{title: "This thread", hint: dollars(t.CostUSD, t.Partial)})
		}
		items = append(items, dialogItem{title: "This project", hint: dollars(c.Project.CostUSD, c.Project.Partial)})
	}

	heading(fmt.Sprintf("Past %d days", usageDays))
	switch {
	case m.usageErr != "":
		items = append(items, dialogItem{title: m.usageErr})
	case m.usage == nil:
		items = append(items, dialogItem{title: "Reading usage…"})
	default:
		type row struct {
			provider, model string
			cost            float64
			tokens          int
		}
		byModel := map[string]*row{}
		var total row
		for _, b := range m.usage.Buckets {
			key := b.Provider + "/" + b.Model
			r := byModel[key]
			if r == nil {
				r = &row{provider: b.Provider, model: b.Model}
				byModel[key] = r
			}
			r.cost += b.CostUSD
			r.tokens += b.Tokens()
			total.cost += b.CostUSD
			total.tokens += b.Tokens()
		}
		items = append(items, dialogItem{title: "Total", hint: fmt.Sprintf("$%.2f · %s tokens", total.cost, compact(total.tokens))})
		rows := make([]*row, 0, len(byModel))
		for _, r := range byModel {
			rows = append(rows, r)
		}
		slices.SortFunc(rows, func(a, b *row) int { return cmp.Or(cmp.Compare(b.cost, a.cost), cmp.Compare(b.tokens, a.tokens)) })
		for _, r := range rows {
			items = append(items, dialogItem{title: r.model, detail: r.provider, hint: fmt.Sprintf("$%.2f · %s", r.cost, compact(r.tokens))})
		}
	}

	cursor := 0
	if m.dialog != nil && m.dialog.title == "Usage" {
		cursor = m.dialog.cursor
	}
	m.dialog = newDialog("Usage", items, func(dialogItem) tea.Cmd { return nil })
	m.dialog.cursor = min(cursor, len(items)-1)
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func meter(percent float64, width int) string {
	filled := min(width, max(0, int(percent/100*float64(width)+0.5)))
	return strings.Repeat("█", filled) + strings.Repeat("░", width-filled)
}

func dollars(v float64, partial bool) string {
	s := fmt.Sprintf("$%.2f", v)
	if partial {
		s += "+"
	}
	return s
}

func compact(n int) string {
	switch {
	case n >= 1_000_000_000:
		return fmt.Sprintf("%.1fB", float64(n)/1e9)
	case n >= 1_000_000:
		return fmt.Sprintf("%.1fM", float64(n)/1e6)
	case n >= 1_000:
		return fmt.Sprintf("%.1fk", float64(n)/1e3)
	}
	return fmt.Sprint(n)
}

func shortDuration(d time.Duration) string {
	switch {
	case d >= 48*time.Hour:
		return fmt.Sprintf("%dd", int(d.Hours()/24))
	case d >= time.Hour:
		return fmt.Sprintf("%dh %dm", int(d.Hours()), int(d.Minutes())%60)
	}
	return fmt.Sprintf("%dm", max(1, int(d.Minutes())))
}

// contextLabel is the open thread's context fill, for the status line.
func (m *model) contextLabel() (string, float64) {
	t := m.shell.Thread(m.threadID)
	if t == nil || t.ContextUsage == nil || t.ContextUsage.MaxTokens <= 0 {
		return "", 0
	}
	pct := float64(t.ContextUsage.UsedTokens) / float64(t.ContextUsage.MaxTokens) * 100
	return fmt.Sprintf("%.0f%% context", pct), pct
}
