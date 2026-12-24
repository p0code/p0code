package tui

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"charm.land/glamour/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"p0d/internal/p0api"
)

func truncate(s string, w int) string {
	if w <= 0 {
		return ""
	}
	return ansi.Truncate(s, w, "…")
}

func stripANSI(s string) string { return ansi.Strip(s) }

// Visible spells out control, text-direction and invisible characters, so text the
// user is asked to approve cannot hide or reorder part of itself.
func Visible(s string) string { return visible(s) }

// Zero-width joiners stay: emoji and several scripts need them.
func hidden(r rune) bool {
	return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) && r != 0x200c && r != 0x200d ||
		unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r)
}

func visible(s string) string {
	var b strings.Builder
	for _, r := range strings.ReplaceAll(s, "\r\n", "\n") {
		if r != '\n' && r != '\t' && hidden(r) {
			b.WriteString(strings.Trim(strconv.QuoteRuneToASCII(r), "'"))
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// printable keeps text, colors and links. Bubble Tea hands device control strings and
// UTF-8 C1 characters on to the terminal, and a thread can hold either.
func printable(s string) string {
	var b strings.Builder
	p := ansi.GetParser()
	defer ansi.PutParser(p)
	var state byte
	for len(s) > 0 {
		seq, width, n, next := ansi.DecodeSequence(s, state, p)
		state, s = next, s[n:]
		first, _ := utf8.DecodeRuneInString(seq)
		switch {
		case width > 0, seq == "\n", seq == "\t",
			ansi.HasCsiPrefix(seq) && p.Command() == 'm',
			ansi.HasOscPrefix(seq) && p.Command() == 8,
			first != utf8.RuneError && !unicode.IsControl(first):
			b.WriteString(seq)
		}
	}
	return b.String()
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i] + " …"
	}
	return s
}

// lastLines keeps the final n lines of s and says how many it dropped.
func lastLines(s string, n int) (string, int) {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) <= n {
		return strings.Join(lines, "\n"), 0
	}
	return strings.Join(lines[len(lines)-n:], "\n"), len(lines) - n
}

func firstLines(s string, n int) (string, int) {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) <= n {
		return strings.Join(lines, "\n"), 0
	}
	return strings.Join(lines[:n], "\n"), len(lines) - n
}

// renderer draws turn items, caching each one until it changes.
type renderer struct {
	t        theme
	dark     bool
	width    int
	md       *glamour.TermRenderer
	thinking bool
	details  bool
	// root is the project folder; paths under it are shown relative.
	root  string
	home  string
	cache map[string]cached
}

type cached struct {
	key string
	out string
}

func newRenderer(t theme, dark bool) *renderer {
	home, _ := os.UserHomeDir()
	return &renderer{t: t, dark: dark, home: home, cache: map[string]cached{}}
}

func (r *renderer) setRoot(root string) {
	if root != r.root {
		r.root = root
		clear(r.cache)
	}
}

// path shortens p against the project root, then the home folder.
func (r *renderer) path(p string) string {
	if r.root != "" {
		if rel, err := filepath.Rel(r.root, p); err == nil && !strings.HasPrefix(rel, "..") {
			return rel
		}
	}
	return shortHome(p, r.home)
}

func shortHome(p, home string) string {
	if home != "" && (p == home || strings.HasPrefix(p, home+string(os.PathSeparator))) {
		return "~" + p[len(home):]
	}
	return p
}

// toolSummary picks the argument that says what a tool call did.
func (r *renderer) toolSummary(raw json.RawMessage) string {
	var args map[string]any
	if json.Unmarshal(raw, &args) != nil {
		return firstLine(p0api.StringField(raw))
	}
	for _, k := range []string{"command", "cmd", "file_path", "filePath", "path", "pattern", "query", "url", "description", "prompt"} {
		if v, ok := args[k].(string); ok && v != "" {
			if strings.Contains(k, "path") || strings.HasPrefix(v, "/") {
				v = r.path(v)
			}
			return firstLine(v)
		}
	}
	b, _ := json.Marshal(args)
	return string(b)
}

func (r *renderer) setWidth(w int) {
	if w == r.width {
		return
	}
	r.width = w
	style := "dark"
	if !r.dark {
		style = "light"
	}
	r.md, _ = glamour.NewTermRenderer(glamour.WithStandardStyle(style), glamour.WithWordWrap(max(20, w-2)))
	clear(r.cache)
}

func (r *renderer) markdown(s string) string {
	if r.md == nil {
		return s
	}
	out, err := r.md.Render(s)
	if err != nil {
		return s
	}
	return strings.Trim(out, "\n")
}

func (r *renderer) item(it *p0api.TurnItem) string {
	key := fmt.Sprintf("%s|%s|%d|%s|%t|%t|%d", it.UpdatedAt, it.Status, len(it.Text)+len(it.Output)+len(it.Markdown), it.Phase, r.thinking, r.details, r.width)
	if c, ok := r.cache[it.ID]; ok && c.key == key {
		return c.out
	}
	out := r.draw(it)
	r.cache[it.ID] = cached{key: key, out: out}
	return out
}

func (r *renderer) statusGlyph(status string) string {
	t := r.t
	switch status {
	case "completed":
		return t.fg(t.success).Render("✓")
	case "failed":
		return t.fg(t.danger).Render("✗")
	case "cancelled", "interrupted":
		return t.fg(t.muted).Render("■")
	case "waiting":
		return t.fg(t.warning).Render("△")
	default:
		return t.fg(t.accent).Render("●")
	}
}

func (r *renderer) toolLine(glyph, label, detail string) string {
	t := r.t
	line := glyph + " " + t.bold(t.text).Render(label)
	if detail != "" {
		line += " " + t.fg(t.muted).Render(truncate(detail, r.width-lipgloss.Width(line)-1))
	}
	return line
}

func (r *renderer) indent(s string) string {
	return lipgloss.NewStyle().PaddingLeft(2).Width(r.width).Render(s)
}

func (r *renderer) draw(it *p0api.TurnItem) string {
	t := r.t
	w := r.width
	switch it.Type {
	case "user_message":
		return lipgloss.NewStyle().
			Border(lipgloss.ThickBorder(), false, false, false, true).BorderForeground(t.accent).
			PaddingLeft(1).Width(w).Foreground(t.text).
			Render(strings.TrimSpace(it.Text))

	case "assistant_message":
		if strings.TrimSpace(it.Text) == "" {
			return ""
		}
		return r.markdown(it.Text)

	case "reasoning":
		text := strings.TrimSpace(it.Text)
		if text == "" {
			return ""
		}
		head := t.fg(t.muted).Italic(true).Render("Thinking")
		if !r.thinking {
			if !it.Streaming {
				return head
			}
			text, _ = lastLines(text, 3)
		}
		body := lipgloss.NewStyle().Foreground(t.muted).Italic(true).Width(w - 2).Render(text)
		return head + "\n" + r.indent(body)

	case "command_execution":
		input := p0api.StringField(it.Input)
		out := r.toolLine(r.statusGlyph(it.Status), "$", firstLine(input))
		output := strings.TrimRight(p0api.StringField(it.Output), "\n")
		if it.ExitCode != nil && *it.ExitCode != 0 {
			out += t.fg(t.danger).Render(fmt.Sprintf("  exit %d", *it.ExitCode))
		}
		if output == "" {
			return out
		}
		limit := 6
		if r.details {
			limit = 400
		}
		shown, dropped := lastLines(output, limit)
		body := t.fg(t.muted).Render(ansi.Hardwrap(ansi.Strip(shown), w-4, true))
		if dropped > 0 {
			body = t.fg(t.faint).Render(fmt.Sprintf("… %d earlier lines", dropped)) + "\n" + body
		}
		return out + "\n" + r.indent(body)

	case "file_change":
		detail := ""
		if it.Additions != nil || it.Deletions != nil {
			a, d := 0, 0
			if it.Additions != nil {
				a = *it.Additions
			}
			if it.Deletions != nil {
				d = *it.Deletions
			}
			detail = t.fg(t.success).Render(fmt.Sprintf("+%d", a)) + " " + t.fg(t.danger).Render(fmt.Sprintf("-%d", d))
		}
		out := r.statusGlyph(it.Status) + " " + t.bold(t.text).Render("Edit") + " " + t.fg(t.text).Render(r.path(it.FileName)) + " " + detail
		if it.DiffStr == "" {
			return out
		}
		limit := 12
		if r.details {
			limit = 1000
		}
		return out + "\n" + r.indent(r.diff(it.DiffStr, limit))

	case "dynamic_tool":
		name := it.ToolName
		if name == "" {
			name = it.Title
		}
		if name == "" {
			name = "tool"
		}
		out := r.toolLine(r.statusGlyph(it.Status), name, r.toolSummary(it.Input))
		if r.details {
			if output := p0api.StringField(it.Output); output != "" {
				shown, _ := firstLines(output, 40)
				out += "\n" + r.indent(t.fg(t.muted).Render(ansi.Hardwrap(ansi.Strip(shown), w-4, true)))
			}
		}
		return out

	case "file_search":
		return r.toolLine(r.statusGlyph(it.Status), "Search", it.Pattern)

	case "web_search":
		return r.toolLine(r.statusGlyph(it.Status), "Web", strings.Join(it.Patterns, ", "))

	case "todo_list":
		var b strings.Builder
		b.WriteString(t.bold(t.text).Render("Plan"))
		for _, s := range it.Steps {
			box := t.fg(t.faint).Render("○")
			text := t.fg(t.text).Render(s.Text)
			switch s.Status {
			case "completed":
				box, text = t.fg(t.success).Render("●"), t.fg(t.muted).Strikethrough(true).Render(s.Text)
			case "running":
				box = t.fg(t.accent).Render("◐")
			}
			b.WriteString("\n  " + box + " " + text)
		}
		return b.String()

	case "proposed_plan":
		return t.bold(t.accent).Render("Proposed plan") + "\n" + r.markdown(it.Markdown)

	case "approval_request":
		prompt := it.Prompt
		if prompt == "" {
			prompt = it.Reason
		}
		label := "Permission · " + it.RequestKind
		glyph := t.fg(t.warning).Render("△")
		if it.Status != "pending" && it.Status != "waiting" && it.Status != "" {
			glyph = r.statusGlyph(it.Status)
		}
		return r.toolLine(glyph, label, firstLine(prompt))

	case "user_input_request":
		var b strings.Builder
		for i, q := range it.Questions {
			if i > 0 {
				b.WriteByte('\n')
			}
			glyph := t.fg(t.warning).Render("?")
			if it.Status != "pending" && it.Status != "waiting" && it.Status != "" {
				glyph = r.statusGlyph(it.Status)
			}
			b.WriteString(r.toolLine(glyph, q.Header, q.Question))
		}
		return b.String()

	case "error":
		msg := it.Title
		if it.Failure != nil && it.Failure.Message != "" {
			msg = it.Failure.Message
		}
		return lipgloss.NewStyle().Foreground(t.danger).Width(w).Render("✗ " + msg)

	case "system_notice":
		return lipgloss.NewStyle().Foreground(t.muted).Width(w).Render(it.Message)

	case "run_interrupt_result":
		return t.fg(t.muted).Render("■ Interrupted")

	case "run_interrupt_request", "checkpoint", "thread_created", "notification":
		return ""
	}
	if it.Title == "" {
		return ""
	}
	return t.fg(t.muted).Render("· " + truncate(it.Title, w-2))
}

func (r *renderer) diff(diff string, limit int) string {
	t := r.t
	var lines []string
	for _, l := range strings.Split(strings.TrimRight(diff, "\n"), "\n") {
		if strings.HasPrefix(l, "diff ") || strings.HasPrefix(l, "index ") || strings.HasPrefix(l, "--- ") || strings.HasPrefix(l, "+++ ") {
			continue
		}
		lines = append(lines, l)
	}
	dropped := 0
	if len(lines) > limit {
		dropped = len(lines) - limit
		lines = lines[:limit]
	}
	for i, l := range lines {
		l = truncate(ansi.Strip(strings.ReplaceAll(l, "\t", "  ")), r.width-4)
		switch {
		case strings.HasPrefix(l, "+"):
			lines[i] = t.fg(t.success).Render(l)
		case strings.HasPrefix(l, "-"):
			lines[i] = t.fg(t.danger).Render(l)
		case strings.HasPrefix(l, "@@"):
			lines[i] = t.fg(t.accent).Render(l)
		default:
			lines[i] = t.fg(t.muted).Render(l)
		}
	}
	if dropped > 0 {
		lines = append(lines, t.fg(t.faint).Render(fmt.Sprintf("… %d more lines", dropped)))
	}
	return strings.Join(lines, "\n")
}

// transcript renders every visible item, separated by blank lines.
func (r *renderer) transcript(items []p0api.TurnItem) string {
	var parts []string
	for i := range items {
		if s := r.item(&items[i]); s != "" {
			parts = append(parts, s)
		}
	}
	return strings.Join(parts, "\n\n")
}
