package tui

import (
	"fmt"
	"strings"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

const logo = `█▀▀█ █▀▀█
█  █ █▄▀█
█▀▀▀ █▄▄█`

func (m *model) View() tea.View {
	var v tea.View
	v.AltScreen = true
	v.MouseMode = tea.MouseModeCellMotion
	v.BackgroundColor = nil
	if m.width == 0 {
		v.SetContent("")
		return v
	}
	w := m.width
	side := ""
	if m.sidebarVisible() {
		side = m.sidebarView(m.height)
		w -= lipgloss.Width(side)
	}
	contentW := min(w-4, 110)

	header := m.headerView(w)
	status := m.statusView(w)
	bottom := m.bottomView(contentW, m.height-lipgloss.Height(header)-lipgloss.Height(status)-1)
	bodyH := max(1, m.height-lipgloss.Height(header)-lipgloss.Height(bottom)-lipgloss.Height(status))

	var body string
	if m.threadID == "" {
		body = lipgloss.Place(w, bodyH, lipgloss.Center, lipgloss.Center, m.welcomeView(contentW))
	} else {
		m.syncTranscript(contentW, bodyH)
		body = lipgloss.PlaceHorizontal(w, lipgloss.Center, m.vp.View())
	}
	screen := lipgloss.JoinVertical(lipgloss.Left,
		header,
		body,
		lipgloss.PlaceHorizontal(w, lipgloss.Center, bottom),
		status,
	)
	if side != "" {
		screen = lipgloss.JoinHorizontal(lipgloss.Top, side, screen)
	}
	if m.dialog != nil {
		box := m.dialog.view(m.t, m.width, m.height)
		x := max(0, (m.width-lipgloss.Width(box))/2)
		y := max(0, min((m.height-lipgloss.Height(box))/3, m.height-lipgloss.Height(box)-1))
		screen = lipgloss.NewCompositor(
			lipgloss.NewLayer(screen),
			lipgloss.NewLayer(box).X(x).Y(y).Z(1),
		).Render()
	}
	v.SetContent(printable(screen))
	title := "p0"
	if t := m.thread(); t != nil && t.Title != "" {
		title = visible(t.Title) + " · p0"
	}
	v.WindowTitle = title
	return v
}

func (m *model) syncTranscript(w, h int) {
	// Measured before resizing: a taller prompt panel must not unpin the transcript.
	atBottom := m.vp.AtBottom() || m.vp.TotalLineCount() == 0
	resized := m.vp.Width() != w || m.vp.Height() != h
	m.vp.SetWidth(w)
	m.vp.SetHeight(h)
	m.r.setWidth(w)
	if p := m.project(); p != nil {
		m.r.setRoot(p.WorkspaceRoot)
	}
	rev := -2
	if m.view != nil {
		rev = m.view.Revision
	}
	lastErr := m.lastError()
	key := fmt.Sprintf("%d|%t|%t|%d|%s", rev, m.r.thinking, m.r.details, w, lastErr)
	if key == m.rendered {
		if atBottom && resized {
			m.vp.GotoBottom()
		}
		return
	}
	m.rendered = key
	if m.view == nil || (len(m.view.Items) == 0 && !m.view.Synced) {
		m.vp.SetContent(m.t.fg(m.t.muted).Render("Loading…"))
		return
	}
	content := m.r.transcript(m.view.Visible())
	if lastErr != "" && !m.busy() {
		content += "\n\n" + lipgloss.NewStyle().Foreground(m.t.danger).Width(w).Render("✗ "+lastErr)
	}
	m.vp.SetContent(content + "\n")
	if atBottom {
		m.vp.GotoBottom()
	}
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (m *model) headerView(w int) string {
	t := m.t
	left := t.bold(t.accent).Render("p0") + "  "
	if m.sidebarVisible() {
		left = ""
	}
	if p := m.project(); p != nil {
		left += t.fg(t.muted).Render(p.Title)
	}
	if th := m.thread(); th != nil {
		title := th.Title
		if title == "" {
			title = "Untitled"
		}
		left += t.fg(t.faint).Render("  /  ") + t.bold(t.text).Render(title)
		if th.Branch != nil && *th.Branch != "" {
			left += t.fg(t.faint).Render("  " + *th.Branch)
		}
		if th.ArchivedAt != nil {
			left += t.fg(t.warning).Render("  archived")
		}
	} else if m.started {
		left += t.fg(t.faint).Render("  /  ") + t.fg(t.text).Render("New thread")
	}
	right := ""
	switch {
	case m.pending() != nil:
		right = t.bold(t.warning).Render("needs you")
	case m.busy() || m.launching:
		right = t.fg(t.accent).Render(m.spin.View() + " working")
	}
	gap := max(1, w-2-lipgloss.Width(left)-lipgloss.Width(right))
	return lipgloss.NewStyle().Padding(0, 1).Render(truncate(left, w-2-lipgloss.Width(right)-1)+strings.Repeat(" ", gap)+right) + "\n"
}

func (m *model) welcomeView(w int) string {
	t := m.t
	lines := []string{t.bold(t.accent).Render(logo), ""}
	switch {
	case !m.connected && !m.shellLoaded:
		lines = append(lines, t.fg(t.muted).Render("Connecting…"))
	case !m.started:
		lines = append(lines, t.fg(t.muted).Render("Loading…"))
	case m.project() == nil:
		lines = append(lines, t.fg(t.muted).Render("No project here yet"), "",
			t.fg(t.text).Render(lipgloss.NewStyle().Width(14).Render("/add"))+t.fg(t.faint).Render(truncateLeft(shortHome(m.opts.Cwd, m.r.home), 48)),
			t.fg(t.text).Render(lipgloss.NewStyle().Width(14).Render("/projects"))+t.fg(t.faint).Render("ctrl+x p"))
	default:
		p := m.project()
		lines = append(lines, t.bold(t.text).Render(p.Title), t.fg(t.muted).Render(truncateLeft(shortHome(p.WorkspaceRoot, m.r.home), 60)), "")
		rows := [][2]string{{"/threads", "ctrl+x l"}, {"/projects", "ctrl+x p"}, {"/model", "ctrl+x m"}, {"/help", "ctrl+x h"}}
		for _, r := range rows {
			lines = append(lines, t.fg(t.text).Render(lipgloss.NewStyle().Width(14).Render(r[0]))+t.fg(t.faint).Render(r[1]))
		}
	}
	return lipgloss.JoinVertical(lipgloss.Center, lines...)
}

func (m *model) bottomView(w, h int) string {
	var parts []string
	if s := m.suggestions(); s != nil && m.pending() == nil {
		parts = append(parts, m.suggestionView(s, w))
	}
	if req := m.pending(); req != nil {
		parts = append(parts, m.promptView(req, w, h))
	} else {
		m.editor.SetWidth(w - 4)
		border := m.t.border
		if m.interactionMode() == "plan" {
			border = m.t.warning
		}
		parts = append(parts, lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).BorderForeground(border).
			Padding(0, 1).Width(w).Render(m.editor.View()))
	}
	return lipgloss.JoinVertical(lipgloss.Left, parts...)
}

func (m *model) suggestionView(s []command, w int) string {
	t := m.t
	var rows []string
	for i, c := range s[:min(len(s), 8)] {
		name := "/" + c.name
		if c.args != "" {
			name += " " + c.args
		}
		row := lipgloss.NewStyle().Width(22).Render(name) + t.fg(t.muted).Render(c.help)
		if i == min(m.suggest, len(s)-1) {
			row = t.bold(t.accent).Render("› ") + row
		} else {
			row = "  " + row
		}
		rows = append(rows, truncate(row, w-2))
	}
	return lipgloss.NewStyle().Padding(0, 1).Render(strings.Join(rows, "\n"))
}

func (m *model) statusView(w int) string {
	t := m.t
	mode := "BUILD"
	badge := lipgloss.NewStyle().Background(t.accent).Foreground(lipgloss.Color("#ffffff")).Bold(true).Padding(0, 1)
	if m.interactionMode() == "plan" {
		mode = "PLAN"
		badge = badge.Background(t.warning).Foreground(lipgloss.Color("#1d1d22"))
	}
	left := badge.Render(mode) + " " + t.fg(t.text).Render(m.config.ModelLabel(m.modelSelection())) +
		t.fg(t.faint).Render("  ·  ") + t.fg(t.muted).Render(m.runtimeMode())
	if label, pct := m.contextLabel(); label != "" {
		c := t.muted
		switch {
		case pct >= 90:
			c = t.danger
		case pct >= 80:
			c = t.warning
		}
		left += t.fg(t.faint).Render("  ·  ") + t.fg(c).Render(label)
	}
	if !m.configLoaded {
		left = badge.Render(mode)
	}

	var right string
	switch {
	case m.leader:
		right = t.bold(t.accent).Render("ctrl+x …")
	case m.toast != "":
		c := t.muted
		if m.toastErr {
			c = t.danger
		}
		right = t.fg(c).Render(visible(m.toast))
	case !m.connected && m.connErr != "":
		right = t.fg(t.danger).Render("● reconnecting")
	case !m.connected:
		right = t.fg(t.muted).Render("● connecting")
	default:
		where := m.config.Environment.Label
		if where == "" {
			where = hostOf(m.opts.URL)
		}
		right = t.fg(t.success).Render("●") + t.fg(t.muted).Render(" "+where)
	}
	right = truncate(right, max(10, min(w/2, w-lipgloss.Width(left)-4)))
	left = truncate(left, max(1, w-3-lipgloss.Width(right)))
	gap := max(1, w-2-lipgloss.Width(left)-lipgloss.Width(right))
	return lipgloss.NewStyle().Padding(0, 1).Render(left + strings.Repeat(" ", gap) + right)
}

// truncateLeft keeps the end of s, which is the telling part of a path.
func truncateLeft(s string, w int) string {
	r := []rune(s)
	if len(r) <= w {
		return s
	}
	return "…" + string(r[len(r)-w+1:])
}
