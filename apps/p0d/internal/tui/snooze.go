package tui

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
)

type snoozeChoice struct {
	label string
	wake  time.Time // zero hides the thread until it is brought back
}

var weekdays = map[string]time.Weekday{
	"sunday": time.Sunday, "monday": time.Monday, "tuesday": time.Tuesday, "wednesday": time.Wednesday,
	"thursday": time.Thursday, "friday": time.Friday, "saturday": time.Saturday,
}

// snoozeChoices mirrors resolveSnoozePresets: soonest first, one per wake minute, then
// "Until I bring it back".
func snoozeChoices(presets []p0api.SnoozePreset, now time.Time) []snoozeChoice {
	if len(presets) == 0 {
		presets = p0api.DefaultSnoozePresets
	}
	var out []snoozeChoice
	for _, p := range presets {
		if c, ok := resolvePreset(p, now); ok {
			out = append(out, c)
		}
	}
	slices.SortStableFunc(out, func(a, b snoozeChoice) int { return a.wake.Compare(b.wake) })
	out = slices.CompactFunc(out, func(a, b snoozeChoice) bool { return a.wake.Truncate(time.Minute).Equal(b.wake.Truncate(time.Minute)) })
	return append(out, snoozeChoice{label: "Until I bring it back"})
}

func resolvePreset(p p0api.SnoozePreset, now time.Time) (snoozeChoice, bool) {
	if p.Kind == "after" {
		if p.Minutes <= 0 {
			return snoozeChoice{}, false
		}
		return snoozeChoice{label: durationLabel(p.Minutes), wake: now.Add(time.Duration(p.Minutes) * time.Minute)}, true
	}
	hour, err1 := strconv.Atoi(p.Time[:min(2, len(p.Time))])
	minute, err2 := strconv.Atoi(p.Time[min(3, len(p.Time)):])
	if err1 != nil || err2 != nil {
		return snoozeChoice{}, false
	}
	days := 0
	switch p.Day {
	case "today":
	case "tomorrow":
		days = 1
	default:
		wd, ok := weekdays[p.Day]
		if !ok {
			return snoozeChoice{}, false
		}
		if days = (int(wd) - int(now.Weekday()) + 7) % 7; days == 0 {
			days = 7
		}
	}
	y, mo, d := now.Date()
	wake := time.Date(y, mo, d+days, hour, minute, 0, 0, now.Location())
	if !wake.After(now) {
		return snoozeChoice{}, false
	}
	var label string
	switch {
	case days == 0 && hour < 12:
		label = "This morning"
	case days == 0 && hour < 17:
		label = "This afternoon"
	case days == 0:
		label = "This evening"
	case days == 1:
		label = "Tomorrow"
	case p.Day == "monday":
		label = "Next week"
	case days == 7:
		label = "Next " + wake.Weekday().String()
	default:
		label = wake.Weekday().String()
	}
	return snoozeChoice{label: label, wake: wake}, true
}

func durationLabel(minutes int) string {
	plural := func(n int, unit string) string {
		if n == 1 {
			return fmt.Sprintf("In %d %s", n, unit)
		}
		return fmt.Sprintf("In %d %ss", n, unit)
	}
	switch {
	case minutes%(24*60) == 0:
		return plural(minutes/(24*60), "day")
	case minutes%60 == 0:
		return plural(minutes/60, "hour")
	}
	return plural(minutes, "minute")
}

func whenLabel(wake, now time.Time) string {
	if wake.YearDay() == now.YearDay() && wake.Year() == now.Year() {
		return wake.Format("15:04")
	}
	return wake.Format("Mon 15:04")
}

// wakeLabel is how long until a snoozed thread wakes, as the sidebar shows it.
func wakeLabel(snoozedUntil string, now time.Time) string {
	wake, err := time.Parse(time.RFC3339Nano, snoozedUntil)
	if err != nil || !wake.After(now) {
		return "now"
	}
	// The final two days of year 9999 represent snoozes without a wake time.
	if !wake.Before(time.Date(9999, 12, 30, 0, 0, 0, 0, time.UTC)) {
		return "∞"
	}
	minutes := max(1, int(wake.Unix()/60-now.Unix()/60))
	switch {
	case minutes < 60:
		return fmt.Sprintf("%dm", minutes)
	case minutes < 24*60:
		return fmt.Sprintf("%dh", (minutes+59)/60)
	}
	return fmt.Sprintf("%dd", (minutes+24*60-1)/(24*60))
}

// canSnooze mirrors the desktop: a thread waiting on an approval would wake at once.
func canSnooze(t *p0api.Thread) bool {
	r := t.PendingRuntimeRequest
	return (r == nil || r.Kind == "user_input") && t.PendingGuestMessages == 0
}

func (m *model) snoozeDialog(t *p0api.Thread) tea.Cmd {
	if !canSnooze(t) {
		return m.notify("Answer "+threadTitle(t)+" before snoozing it", true)
	}
	now := time.Now()
	var items []dialogItem
	for _, c := range snoozeChoices(m.config.Settings.SnoozePresets, now) {
		hint := ""
		if !c.wake.IsZero() {
			hint = whenLabel(c.wake, now)
		}
		items = append(items, dialogItem{title: c.label, hint: hint, value: c.wake})
	}
	// t points into the shell's slice, which shifts when a thread is removed; look the
	// thread up again when a time is picked.
	id := t.ID
	m.dialog = newDialog("Snooze "+truncate(threadTitle(t), 40), items, func(it dialogItem) tea.Cmd {
		t := m.shell.Thread(id)
		if t == nil {
			return m.notify("That thread is gone", true)
		}
		return m.snooze(t, it.value.(time.Time))
	})
	return nil
}

func (m *model) snooze(t *p0api.Thread, wake time.Time) tea.Cmd {
	if !canSnooze(t) {
		return m.notify("Answer "+threadTitle(t)+" before snoozing it", true)
	}
	id, done := t.ID, "Hid "+threadTitle(t)
	if !wake.IsZero() {
		done = "Snoozed " + threadTitle(t) + " until " + whenLabel(wake, time.Now())
	}
	return m.run(func(ctx context.Context, api p0api.API) error { return api.Snooze(ctx, id, wake) }, done)
}
