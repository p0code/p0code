package tui

import (
	"strings"

	"charm.land/bubbles/v2/textinput"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

type dialogItem struct {
	title  string
	detail string
	hint   string // right-aligned, e.g. a key binding
	value  any
	active bool
}

// dialog is a filterable picker drawn over the main view.
type dialog struct {
	title    string
	items    []dialogItem
	filter   textinput.Model
	cursor   int
	onSelect func(dialogItem) tea.Cmd
	// onKey handles extra keys on the highlighted item (e.g. archive in the thread list).
	onKey  map[string]func(dialogItem) tea.Cmd
	footer string
}

func newDialog(title string, items []dialogItem, onSelect func(dialogItem) tea.Cmd) *dialog {
	f := textinput.New()
	f.Placeholder = "Search"
	f.Prompt = ""
	f.Focus()
	d := &dialog{title: title, items: items, filter: f, onSelect: onSelect}
	for i, it := range items {
		if it.active {
			d.cursor = i
			break
		}
	}
	return d
}

func (d *dialog) visible() []dialogItem {
	q := strings.ToLower(strings.TrimSpace(d.filter.Value()))
	if q == "" {
		return d.items
	}
	var out []dialogItem
	for _, it := range d.items {
		hay := strings.ToLower(it.title + " " + it.detail)
		if fuzzy(hay, q) {
			out = append(out, it)
		}
	}
	return out
}

// fuzzy matches when every word of q appears in hay.
func fuzzy(hay, q string) bool {
	for _, w := range strings.Fields(q) {
		if !strings.Contains(hay, w) {
			return false
		}
	}
	return true
}

// update returns (closed, cmd).
func (d *dialog) update(msg tea.Msg) (bool, tea.Cmd) {
	key, ok := msg.(tea.KeyPressMsg)
	if !ok {
		var cmd tea.Cmd
		d.filter, cmd = d.filter.Update(msg)
		return false, cmd
	}
	items := d.visible()
	switch key.String() {
	case "esc", "ctrl+c":
		return true, nil
	case "up", "ctrl+p", "shift+tab":
		if d.cursor > 0 {
			d.cursor--
		}
		return false, nil
	case "down", "ctrl+n", "tab":
		if d.cursor < len(items)-1 {
			d.cursor++
		}
		return false, nil
	case "pgup":
		d.cursor = max(0, d.cursor-10)
		return false, nil
	case "pgdown":
		d.cursor = max(0, min(len(items)-1, d.cursor+10))
		return false, nil
	case "enter":
		if d.cursor < len(items) {
			return true, d.onSelect(items[d.cursor])
		}
		return false, nil
	}
	if fn, ok := d.onKey[key.String()]; ok && d.cursor < len(items) {
		return true, fn(items[d.cursor])
	}
	before := d.filter.Value()
	var cmd tea.Cmd
	d.filter, cmd = d.filter.Update(msg)
	if d.filter.Value() != before {
		d.cursor = 0
	}
	return false, cmd
}

func (d *dialog) view(t theme, width, height int) string {
	w := min(72, width-4)
	inner := w - 4
	d.filter.SetWidth(inner)
	items := d.visible()
	// Border, padding, title and filter take 8 rows, a footer 2 more; keep 2 for the status line.
	chrome := 10
	if d.footer != "" {
		chrome += 2
	}
	rows := max(3, min(len(items), height-chrome))
	start := 0
	if d.cursor >= rows {
		start = d.cursor - rows + 1
	}
	var b strings.Builder
	b.WriteString(lipgloss.JoinHorizontal(lipgloss.Top,
		t.bold(t.text).Render(d.title),
		lipgloss.PlaceHorizontal(inner-lipgloss.Width(d.title), lipgloss.Right, t.fg(t.faint).Render("esc")),
	))
	b.WriteString("\n\n")
	b.WriteString(d.filter.View())
	b.WriteString("\n\n")
	if len(items) == 0 {
		b.WriteString(t.fg(t.muted).Render("Nothing matches"))
	}
	for i := start; i < min(len(items), start+rows); i++ {
		it := items[i]
		marker := "  "
		if it.active {
			marker = "● "
		}
		avail := inner - 2 - lipgloss.Width(it.hint) - 1
		title := truncate(it.title, avail)
		detail := ""
		if it.detail != "" && lipgloss.Width(title)+3 < avail {
			detail = truncate(it.detail, avail-lipgloss.Width(title)-2)
		}
		pad := strings.Repeat(" ", max(1, inner-2-lipgloss.Width(title)-lipgloss.Width(detail)-2*boolInt(detail != "")-lipgloss.Width(it.hint)))
		var row string
		if i == d.cursor {
			plain := marker + title
			if detail != "" {
				plain += "  " + detail
			}
			row = lipgloss.NewStyle().Background(t.accent).Foreground(lipgloss.Color("#ffffff")).Render(plain + pad + it.hint)
		} else {
			row = t.fg(t.accent).Render(marker) + t.fg(t.text).Render(title)
			if detail != "" {
				row += "  " + t.fg(t.muted).Render(detail)
			}
			row += pad + t.fg(t.faint).Render(it.hint)
		}
		b.WriteString(row)
		if i < min(len(items), start+rows)-1 {
			b.WriteByte('\n')
		}
	}
	if d.footer != "" {
		b.WriteString("\n\n" + t.fg(t.faint).Render(d.footer))
	}
	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).BorderForeground(t.border).
		Background(t.panel).Padding(1, 1).Width(w).
		Render(b.String())
}
