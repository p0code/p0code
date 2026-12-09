package tui

import (
	"image/color"

	"charm.land/lipgloss/v2"
)

// theme holds the palette. Colors are adaptive so light terminals stay readable.
type theme struct {
	accent, muted, faint, text, success, warning, danger, panel, border color.Color
}

func newTheme(dark bool) theme {
	pick := lipgloss.LightDark(dark)
	return theme{
		accent:  pick(lipgloss.Color("#6d4aff"), lipgloss.Color("#a58bff")),
		muted:   pick(lipgloss.Color("#6b6b76"), lipgloss.Color("#8b8b96")),
		faint:   pick(lipgloss.Color("#a3a3ad"), lipgloss.Color("#55555f")),
		text:    pick(lipgloss.Color("#1d1d22"), lipgloss.Color("#e6e6ea")),
		success: pick(lipgloss.Color("#1f8a4c"), lipgloss.Color("#5fd38d")),
		warning: pick(lipgloss.Color("#a15c00"), lipgloss.Color("#f2b84b")),
		danger:  pick(lipgloss.Color("#c0262d"), lipgloss.Color("#ff6b6b")),
		panel:   pick(lipgloss.Color("#f3f2f7"), lipgloss.Color("#1c1b22")),
		border:  pick(lipgloss.Color("#d4d2de"), lipgloss.Color("#3a3846")),
	}
}

func (t theme) fg(c color.Color) lipgloss.Style { return lipgloss.NewStyle().Foreground(c) }

func (t theme) bold(c color.Color) lipgloss.Style {
	return lipgloss.NewStyle().Foreground(c).Bold(true)
}
