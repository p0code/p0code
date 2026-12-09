package tui

import (
	"context"
	"fmt"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
)

// setting is one row of the settings dialog. Rows that only flip a value stay in the
// dialog, so several can be changed in one visit.
type setting struct {
	title string
	value func(s *p0api.Settings) string
	pick  func(m *model) tea.Cmd
}

func onOff(b bool) string {
	if b {
		return "On"
	}
	return "Off"
}

func toggle(title, key string, get func(s *p0api.Settings) *bool) setting {
	return setting{
		title: title,
		value: func(s *p0api.Settings) string { return onOff(*get(s)) },
		pick: func(m *model) tea.Cmd {
			v := get(&m.config.Settings)
			*v = !*v
			next := *v
			return m.updateSettings(map[string]any{key: next}, func(s *p0api.Settings) { *get(s) = !next })
		},
	}
}

// autoSettleDays cycles through the choices; 0 is never.
var autoSettleDays = []float64{0, 1, 3, 7, 14, 30}

// next is the choice after cur, wrapping around; an unknown cur starts over.
func next[T comparable](choices []T, cur T) T {
	for i, c := range choices {
		if c == cur {
			return choices[(i+1)%len(choices)]
		}
	}
	return choices[0]
}

// settingRows is filled in init: its rows reopen the settings dialog, which reads it.
var settingRows []setting

func init() {
	settingRows = []setting{
		{
			title: "Default model",
			value: func(s *p0api.Settings) string { return "" },
			pick:  func(m *model) tea.Cmd { m.openDefaultModels(); return nil },
		},
		{
			title: "Default permission mode",
			value: func(s *p0api.Settings) string { return s.DefaultRuntimeMode },
			pick: func(m *model) tea.Cmd {
				was := m.config.Settings.DefaultRuntimeMode
				mode := next(p0api.RuntimeModes, was)
				m.config.Settings.DefaultRuntimeMode = mode
				return m.updateSettings(map[string]any{"defaultRuntimeMode": mode}, func(s *p0api.Settings) { s.DefaultRuntimeMode = was })
			},
		},
		{
			title: "New threads run in",
			value: func(s *p0api.Settings) string {
				if s.DefaultThreadEnvMode != nil && *s.DefaultThreadEnvMode == "worktree" {
					return "A new worktree"
				}
				return "The project folder"
			},
			pick: func(m *model) tea.Cmd {
				was := m.config.Settings.DefaultThreadEnvMode
				next := "worktree"
				if was != nil && *was == "worktree" {
					next = "local"
				}
				m.config.Settings.DefaultThreadEnvMode = &next
				return m.updateSettings(map[string]any{"defaultThreadEnvMode": next}, func(s *p0api.Settings) { s.DefaultThreadEnvMode = was })
			},
		},
		{
			title: "Settle idle threads after",
			value: func(s *p0api.Settings) string {
				if s.SidebarAutoSettleAfterDays == nil {
					return "Never"
				}
				return fmt.Sprintf("%g days", *s.SidebarAutoSettleAfterDays)
			},
			pick: func(m *model) tea.Cmd {
				was := m.config.Settings.SidebarAutoSettleAfterDays
				undo := func(s *p0api.Settings) { s.SidebarAutoSettleAfterDays = was }
				cur := 0.0
				if was != nil {
					cur = *was
				}
				days := next(autoSettleDays, cur)
				if days == 0 {
					m.config.Settings.SidebarAutoSettleAfterDays = nil
					return m.updateSettings(map[string]any{"sidebarAutoSettleAfterDays": nil}, undo)
				}
				m.config.Settings.SidebarAutoSettleAfterDays = &days
				return m.updateSettings(map[string]any{"sidebarAutoSettleAfterDays": days}, undo)
			},
		},
		toggle("Keep the computer awake while agents work", "keepAwakeWhileAgentsWork", func(s *p0api.Settings) *bool { return &s.KeepAwakeWhileAgentsWork }),
		toggle("Snooze threads that hit a usage limit", "snoozeLimitedThreads", func(s *p0api.Settings) *bool { return &s.SnoozeLimitedThreads }),
		toggle("Resume them when the limit resets", "autoResumeLimitedThreads", func(s *p0api.Settings) *bool { return &s.AutoResumeLimitedThreads }),
		toggle("Prompt suggestions", "promptSuggestionsEnabled", func(s *p0api.Settings) *bool { return &s.PromptSuggestionsEnabled }),
		toggle("Guest sharing", "guestSharingEnabled", func(s *p0api.Settings) *bool { return &s.GuestSharingEnabled }),
		toggle("Linked environments", "linkedEnvironmentsEnabled", func(s *p0api.Settings) *bool { return &s.LinkedEnvironmentsEnabled }),
		toggle("Workflows", "workflowsEnabled", func(s *p0api.Settings) *bool { return &s.WorkflowsEnabled }),
	}
}

func (m *model) openSettings(cursor int) {
	var items []dialogItem
	for i, row := range settingRows {
		value := row.value(&m.config.Settings)
		if row.title == "Default model" {
			value = m.config.ModelLabel(m.config.Settings.DefaultModelSelection)
		}
		items = append(items, dialogItem{title: row.title, hint: value, value: i, active: i == cursor})
	}
	m.dialog = newDialog("Settings", items, func(it dialogItem) tea.Cmd {
		i := it.value.(int)
		cmd := settingRows[i].pick(m)
		if m.dialog == nil || m.dialog.title == "Settings" {
			m.openSettings(i)
		}
		return cmd
	})
}

// settingsFailedMsg puts back a setting the server refused; the dialog showed it changed.
type settingsFailedMsg struct {
	undo func(s *p0api.Settings)
	err  error
}

func (m *model) updateSettings(patch map[string]any, undo func(s *p0api.Settings)) tea.Cmd {
	if m.api == nil {
		undo(&m.config.Settings)
		return m.notify("Not connected", true)
	}
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := api.UpdateSettings(ctx, patch); err != nil {
			return settingsFailedMsg{undo, err}
		}
		return nil
	})
}

func (m *model) openDefaultModels() {
	items := m.modelItems(m.config.Settings.DefaultModelSelection)
	m.dialog = newDialog("Default model", items, func(it dialogItem) tea.Cmd {
		sel := it.value.(p0api.ModelSelection)
		was := m.config.Settings.DefaultModelSelection
		m.config.Settings.DefaultModelSelection = &sel
		cmd := m.updateSettings(map[string]any{"defaultModelSelection": sel}, func(s *p0api.Settings) { s.DefaultModelSelection = was })
		m.openSettings(0)
		return cmd
	})
}
