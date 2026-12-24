package tui

import "testing"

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
