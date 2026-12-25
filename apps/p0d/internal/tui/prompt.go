package tui

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"

	"p0d/internal/p0api"
)

// promptState tracks the answer to the pending approval or question.
type promptState struct {
	requestID string
	cursor    int
	question  int
	selected  map[int]bool
	answers   map[string]any
	typing    bool
	sent      bool

	// armedAt is when keys start to answer; the prompt can take over while the user types.
	armedAt time.Time
	// scroll is the first shown line of the request; read is set once its last line was shown.
	scroll, lines, rows int
	read                bool
}

// answerFailedMsg re-arms the prompt for requestID so the user can answer again.
type answerFailedMsg struct {
	requestID string
	err       error
}

type choice struct {
	label, detail, value string
	custom               bool
}

var defaultApprovalOptions = []p0api.ApprovalOption{
	{Decision: "accept", Label: "Allow once"},
	{Decision: "acceptForSession", Label: "Allow for this session"},
	{Decision: "decline", Label: "Deny"},
}

func (m *model) syncPrompt(req *p0api.TurnItem) {
	if m.prompt.requestID != req.RequestID {
		m.prompt = promptState{requestID: req.RequestID, selected: map[int]bool{}, answers: map[string]any{}, armedAt: time.Now().Add(m.promptDelay)}
		if req.Type == "approval_request" {
			m.prompt.cursor = -1
		}
	}
}

// refuses reports whether a decision only turns the request down.
func refuses(decision string) bool { return decision == "decline" || decision == "cancel" }

func (m *model) choices(req *p0api.TurnItem) []choice {
	if req.Type == "approval_request" {
		opts := req.Options
		if len(opts) == 0 {
			opts = defaultApprovalOptions
		}
		out := make([]choice, len(opts))
		for i, o := range opts {
			out[i] = choice{label: o.Label, detail: o.Warning, value: o.Decision}
		}
		return out
	}
	if m.prompt.question >= len(req.Questions) {
		return nil
	}
	q := req.Questions[m.prompt.question]
	var out []choice
	for _, o := range q.Options {
		v := o.Value
		if v == "" {
			v = o.Label
		}
		out = append(out, choice{label: o.Label, detail: o.Description, value: v})
	}
	if q.AllowCustomAnswer || len(q.Options) == 0 {
		out = append(out, choice{label: "Type your own answer", custom: true})
	}
	return out
}

func (m *model) promptKey(req *p0api.TurnItem, k string) tea.Cmd {
	m.syncPrompt(req)
	if m.prompt.sent {
		return nil
	}
	if m.prompt.scrolls(k) {
		return nil
	}
	choices := m.choices(req)
	if now := time.Now(); now.Before(m.prompt.armedAt) || !promptKeys[k] && !isChoice(k, len(choices)) {
		// Still typing a message, so the rest of it must not answer either.
		m.prompt.armedAt = now.Add(m.promptDelay)
		return nil
	}
	switch k {
	case "up", "k":
		m.prompt.cursor = max(0, m.prompt.cursor-1)
		return nil
	case "down", "j":
		m.prompt.cursor = max(0, min(len(choices)-1, m.prompt.cursor+1))
		return nil
	case "space":
		if m.prompt.cursor < len(choices) && m.prompt.question < len(req.Questions) &&
			req.Questions[m.prompt.question].MultiSelect && !choices[m.prompt.cursor].custom {
			m.prompt.selected[m.prompt.cursor] = !m.prompt.selected[m.prompt.cursor]
		}
		return nil
	case "esc":
		if req.Type == "user_input_request" {
			id, rid := m.threadID, req.RequestID
			return m.sendAnswer(rid, func(ctx context.Context, api p0api.API) error { return api.DismissQuestion(ctx, id, rid) })
		}
		return nil
	case "enter":
		return m.choose(req, choices, m.prompt.cursor)
	}
	if isChoice(k, len(choices)) {
		n, _ := strconv.Atoi(k)
		m.prompt.cursor = n - 1
		return m.choose(req, choices, n-1)
	}
	return nil
}

var promptKeys = map[string]bool{"up": true, "k": true, "down": true, "j": true, "space": true, "esc": true, "enter": true}

func isChoice(k string, n int) bool {
	i, err := strconv.Atoi(k)
	return err == nil && i >= 1 && i <= n
}

// scrolls moves through a request too long to show at once.
func (p *promptState) scrolls(k string) bool {
	last := p.lines - p.rows
	if last <= 0 {
		return false
	}
	switch k {
	case "pgup":
		p.scroll -= p.rows
	case "pgdown":
		p.scroll += p.rows
	case "shift+up":
		p.scroll--
	case "shift+down":
		p.scroll++
	default:
		return false
	}
	p.scroll = max(0, min(last, p.scroll))
	return true
}

func (m *model) choose(req *p0api.TurnItem, choices []choice, i int) tea.Cmd {
	if i < 0 || i >= len(choices) {
		return nil
	}
	c := choices[i]
	id, rid := m.threadID, req.RequestID
	if req.Type == "approval_request" {
		if !m.prompt.read && !refuses(c.value) {
			return m.notify("Read the whole request first (pgdn)", false)
		}
		return m.sendAnswer(rid, func(ctx context.Context, api p0api.API) error { return api.Approve(ctx, id, rid, c.value) })
	}
	if m.prompt.question >= len(req.Questions) {
		return nil
	}
	if c.custom {
		m.prompt.typing = true
		m.editor.Reset()
		return nil
	}
	q := req.Questions[m.prompt.question]
	if q.MultiSelect {
		var picked []string
		for j, ch := range choices {
			if m.prompt.selected[j] && !ch.custom {
				picked = append(picked, ch.value)
			}
		}
		if len(picked) == 0 {
			picked = []string{c.value}
		}
		m.prompt.answers[q.ID] = picked
	} else {
		m.prompt.answers[q.ID] = c.value
	}
	return m.nextQuestion(req)
}

func (m *model) answerCustom(req *p0api.TurnItem, text string) tea.Cmd {
	m.syncPrompt(req)
	m.prompt.typing = false
	if req.Type != "user_input_request" || m.prompt.question >= len(req.Questions) {
		return nil
	}
	q := req.Questions[m.prompt.question]
	if q.MultiSelect {
		m.prompt.answers[q.ID] = []string{text}
	} else {
		m.prompt.answers[q.ID] = text
	}
	return m.nextQuestion(req)
}

func (m *model) nextQuestion(req *p0api.TurnItem) tea.Cmd {
	if m.prompt.question+1 < len(req.Questions) {
		m.prompt.question++
		m.prompt.cursor = 0
		m.prompt.selected = map[int]bool{}
		return nil
	}
	// The last question stays on screen so a failed send can be retried from it.
	id, rid, answers := m.threadID, req.RequestID, m.prompt.answers
	return m.sendAnswer(rid, func(ctx context.Context, api p0api.API) error { return api.Answer(ctx, id, rid, answers) })
}

// sendAnswer locks the prompt while the answer is in flight; only its own failure unlocks it.
func (m *model) sendAnswer(requestID string, fn func(ctx context.Context, api p0api.API) error) tea.Cmd {
	if m.api == nil {
		return m.notify("Not connected", true)
	}
	m.prompt.sent = true
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := fn(ctx, api); err != nil {
			return answerFailedMsg{requestID, err}
		}
		return nil
	})
}

// promptView draws the request in at most height rows, choices included.
func (m *model) promptView(req *p0api.TurnItem, width, height int) string {
	m.syncPrompt(req)
	t := m.t
	inner := width - 4
	var b strings.Builder
	if req.Type == "approval_request" {
		title := "Permission required"
		if req.RequestKind != "" {
			title += " · " + visible(req.RequestKind)
		}
		b.WriteString(t.bold(t.warning).Render(title))
		var parts []string
		if text := strings.TrimSpace(visible(req.Prompt)); text != "" {
			parts = append(parts, lipgloss.NewStyle().Foreground(t.text).Width(inner).Render(text))
		}
		if req.Reason != "" && req.Reason != req.Prompt {
			parts = append(parts, lipgloss.NewStyle().Foreground(t.muted).Width(inner).Render(visible(req.Reason)))
		}
		// Border, title and the blank line above the choices.
		b.WriteString(m.promptText(strings.Join(parts, "\n"), height-4-len(m.choices(req))))
	} else {
		if m.prompt.question >= len(req.Questions) {
			return ""
		}
		q := req.Questions[m.prompt.question]
		head := visible(q.Header)
		if len(req.Questions) > 1 {
			head += fmt.Sprintf("  %d/%d", m.prompt.question+1, len(req.Questions))
		}
		b.WriteString(t.bold(t.warning).Render(head))
		b.WriteString("\n" + lipgloss.NewStyle().Foreground(t.text).Width(inner).Render(visible(q.Question)))
	}
	b.WriteString("\n")
	if m.prompt.sent {
		b.WriteString("\n" + t.fg(t.muted).Render("Sending…"))
	} else if m.prompt.typing {
		b.WriteString("\n" + m.editor.View())
	} else {
		multi := req.Type == "user_input_request" && req.Questions[m.prompt.question].MultiSelect
		for i, c := range m.choices(req) {
			label := fmt.Sprintf("%d. %s", i+1, visible(c.label))
			if multi && !c.custom {
				box := "[ ] "
				if m.prompt.selected[i] {
					box = "[x] "
				}
				label = box + label
			}
			line := "  " + label
			style := t.fg(t.text)
			if i == m.prompt.cursor {
				line = "› " + label
				style = t.bold(t.accent)
			}
			line = style.Render(line)
			if c.detail != "" && c.detail != c.label {
				line += "  " + t.fg(t.muted).Render(visible(c.detail))
			}
			b.WriteString("\n" + truncate(line, inner))
		}
	}
	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).BorderForeground(t.warning).
		Padding(0, 1).Width(width).Render(b.String())
}

// promptText shows the part of a wrapped request that fits in rows.
func (m *model) promptText(text string, rows int) string {
	p := &m.prompt
	if text == "" {
		p.read = true
		return ""
	}
	lines := strings.Split(text, "\n")
	p.lines, p.rows = len(lines), len(lines)
	if len(lines) > rows {
		p.rows = max(1, rows-1) // the last row says where this is
	}
	p.scroll = max(0, min(p.scroll, p.lines-p.rows))
	end := p.scroll + p.rows
	out := "\n" + strings.Join(lines[p.scroll:end], "\n")
	if p.rows < p.lines {
		out += "\n" + m.t.fg(m.t.warning).Render(fmt.Sprintf("Lines %d-%d of %d · pgup/pgdn", p.scroll+1, end, p.lines))
	}
	if end == p.lines {
		p.read = true
	}
	return out
}
