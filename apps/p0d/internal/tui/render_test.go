package tui

import (
	"strings"
	"testing"

	"charm.land/lipgloss/v2"

	"p0d/internal/p0api"
)

func TestVisibleSpellsOutHiddenCharacters(t *testing.T) {
	for in, want := range map[string]string{
		"ls\n\tmore":            "ls\n\tmore",
		"a\r\nb":                "a\nb",
		"a\x1b[8mb\x1b[0m":      `a\x1b[8mb\x1b[0m`,
		"a\rb\x07":              `a\rb\a`,
		"a\u202eb\u009bc":       `a\u202eb\u009bc`,
		"r\u200bm\u3164\u2028x": `r\u200bm\u3164\u2028x`,
		"測試 👩‍💻 it's":           "測試 👩‍💻 it's",
	} {
		if got := visible(in); got != want {
			t.Errorf("visible(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestScreenHoldsOnlyTextColorsAndLinks(t *testing.T) {
	m := newModel(Options{})
	m.width, m.height = 100, 30
	m.toast = ""
	m.shell.Projects = []p0api.Project{{ID: "p", Title: "a\x1bPx\x1b\\b\u009dc\u009cd"}}
	m.shell.Threads = []p0api.Thread{{ID: "t", ProjectID: "p", Title: "e\x1b_x\x1b\\f"}}
	m.threadID = "t"
	screen := m.View().Content
	for _, bad := range []string{"\x1bP", "\x1b_", "\u009d", "\u009c"} {
		if strings.Contains(screen, bad) {
			t.Errorf("the screen holds %q", bad)
		}
	}
	for in, want := range map[string]string{
		"\x1b[1;31mred\x1b[m\n測試 👩‍💻 e\u0301":       "\x1b[1;31mred\x1b[m\n測試 👩‍💻 e\u0301",
		"\x1b]8;;https://a\x1b\\link\x1b]8;;\x1b\\": "\x1b]8;;https://a\x1b\\link\x1b]8;;\x1b\\",
		"a\x1b[2Jb\x1bcc\x07d":                      "abcd",
		"a\x1bPnot ended \x1b[31mred":               "a\x1b[31mred",
	} {
		if got := printable(in); got != want {
			t.Errorf("printable(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestMeterStaysInItsWidth(t *testing.T) {
	for _, percent := range []float64{-50, 0, 50, 100, 300} {
		if got := lipgloss.Width(meter(percent, 12)); got != 12 {
			t.Errorf("meter(%v) is %d wide", percent, got)
		}
	}
}
