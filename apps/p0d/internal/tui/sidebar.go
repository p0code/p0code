package tui

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"

	"p0d/internal/p0api"
)

const sidebarWidth = 34

type rowKind int

const (
	rowShelf  rowKind = iota // a shelf heading; enter folds or unfolds it
	rowThread                // a thread; live agents nest under their parent
	rowMore                  // "Show N more" at the end of an unfolded settled shelf
	rowGap                   // the blank line between pinned and active threads
	rowNew                   // "New thread", always first
)

// Shelves sit under the active list in the desktop sidebar's order and start folded.
var shelves = []struct{ name, label string }{
	{"working", "Working"}, {"snoozed", "Snoozed"}, {"hidden", "Hidden"}, {"settled", "Settled"},
}

const (
	settledFirstPage = 10
	settledPage      = 25
)

type sideRow struct {
	kind   rowKind
	key    string
	label  string
	shelf  string
	count  int
	thread *p0api.Thread
	depth  int
}

// sideRows lays the threads out the way the desktop sidebar does: pinned, then active,
// then the Working, Snoozed, Hidden and Settled shelves. Snoozed wins over settled, settled
// over pinned; Working takes running threads out of the active list.
func (m *model) sideRows() []sideRow {
	now := time.Now()
	children := map[string][]*p0api.Thread{}
	var top []*p0api.Thread
	for i := range m.shell.Threads {
		t := &m.shell.Threads[i]
		if t.DeletedAt != nil || t.ArchivedAt != nil {
			continue
		}
		if t.Lineage.RelationshipToParent == "subagent" && t.Lineage.ParentThreadID != "" {
			if t.Working() || t.NeedsYou() {
				children[t.Lineage.ParentThreadID] = append(children[t.Lineage.ParentThreadID], t)
			}
			continue
		}
		if t.Lineage.Listed() {
			top = append(top, t)
		}
	}
	rows := []sideRow{{kind: rowNew, key: "new", label: "New thread"}}
	if len(top) == 0 {
		return rows
	}

	groups := map[string][]*p0api.Thread{}
	for _, t := range top {
		var g string
		switch {
		case t.Hidden(now):
			g = "hidden"
		case t.Snoozed(now):
			g = "snoozed"
		case t.Settled():
			g = "settled"
		case t.Pinned():
			g = "pinned"
		case t.Working():
			g = "working"
		default:
			g = "active"
		}
		groups[g] = append(groups[g], t)
	}
	for g, list := range groups {
		slices.SortStableFunc(list, shelfOrder[g])
	}

	add := func(t *p0api.Thread, depth int) {
		rows = append(rows, sideRow{kind: rowThread, key: "t:" + t.ID, thread: t, depth: depth})
		kids := children[t.ID]
		slices.SortStableFunc(kids, newestFirst(func(t *p0api.Thread) string { return t.UpdatedAt }))
		for _, k := range kids {
			rows = append(rows, sideRow{kind: rowThread, key: "t:" + k.ID, thread: k, depth: depth + 1})
		}
	}
	for _, t := range groups["pinned"] {
		add(t, 0)
	}
	if len(groups["pinned"]) > 0 && len(groups["active"]) > 0 {
		rows = append(rows, sideRow{kind: rowGap, key: "gap"})
	}
	for _, t := range groups["active"] {
		add(t, 0)
	}
	for _, sh := range shelves {
		list := groups[sh.name]
		if len(list) == 0 && sh.name != "settled" {
			continue
		}
		key := "s:" + sh.name
		rows = append(rows, sideRow{kind: rowShelf, key: key, label: sh.label, shelf: sh.name, count: len(list)})
		if !m.expanded[key] {
			// A folded shelf still shows the open thread, so you never lose your place.
			if i := slices.IndexFunc(list, func(t *p0api.Thread) bool { return t.ID == m.threadID }); i >= 0 {
				add(list[i], 0)
			}
			continue
		}
		shown := len(list)
		if sh.name == "settled" {
			shown = min(shown, settledFirstPage+m.settledMore)
		}
		for _, t := range list[:shown] {
			add(t, 0)
		}
		if rest := len(list) - shown; rest > 0 {
			rows = append(rows, sideRow{kind: rowMore, key: "m:settled", label: fmt.Sprintf("Show %d more", min(rest, settledPage))})
		}
	}
	return rows
}

func stamp(values ...*string) string {
	best := ""
	for _, v := range values {
		if v != nil && *v > best {
			best = *v
		}
	}
	return best
}

func newestFirst(at func(*p0api.Thread) string) func(a, b *p0api.Thread) int {
	return func(a, b *p0api.Thread) int {
		if c := strings.Compare(at(b), at(a)); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	}
}

// shelfOrder follows the desktop sidebar's sort within each section.
var shelfOrder = map[string]func(a, b *p0api.Thread) int{
	"pinned": func(a, b *p0api.Thread) int {
		switch {
		case a.PinOrderKey != nil && b.PinOrderKey != nil:
			return strings.Compare(*a.PinOrderKey, *b.PinOrderKey)
		case a.PinOrderKey != nil:
			return -1
		case b.PinOrderKey != nil:
			return 1
		}
		return newestFirst(func(t *p0api.Thread) string { return t.CreatedAt })(a, b)
	},
	// Active threads rise when they come back: created, unsettled, asked or finished.
	"active": newestFirst(func(t *p0api.Thread) string {
		return stamp(&t.CreatedAt, t.UnsettledAt, t.LatestRunRequestedAt, t.LatestRunCompletedAt)
	}),
	"working": newestFirst(func(t *p0api.Thread) string {
		sent := t.LatestUserAuthoredAt
		if sent == nil {
			sent = t.LatestRunRequestedAt
		}
		return stamp(&t.CreatedAt, sent)
	}),
	"snoozed": func(a, b *p0api.Thread) int { return strings.Compare(stamp(a.SnoozedUntil), stamp(b.SnoozedUntil)) },
	"hidden":  newestFirst(func(t *p0api.Thread) string { return stamp(t.SnoozedAt) }),
	"settled": newestFirst(func(t *p0api.Thread) string {
		if t.SettledAt != nil {
			return *t.SettledAt
		}
		if s := stamp(t.LatestUserMessageAt, t.LatestRunRequestedAt, t.LatestRunStartedAt, t.LatestRunCompletedAt); s != "" {
			return s
		}
		return t.UpdatedAt
	}),
}

func selectable(r sideRow) bool { return r.kind != rowGap }

// sideIndex finds the highlighted row, falling back to the open thread.
func (m *model) sideIndex(rows []sideRow) int {
	for _, key := range []string{m.sideKey, "t:" + m.threadID} {
		if i := slices.IndexFunc(rows, func(r sideRow) bool { return r.key == key }); i >= 0 {
			return i
		}
	}
	return slices.IndexFunc(rows, selectable)
}

func (m *model) moveSide(delta int) {
	rows := m.sideRows()
	i := m.sideIndex(rows)
	for j := i + delta; j >= 0 && j < len(rows); j += delta {
		if selectable(rows[j]) {
			m.sideKey = rows[j].key
			return
		}
	}
}

// stepThread opens the previous or next thread in sidebar order.
func (m *model) stepThread(delta int) {
	rows := m.sideRows()
	i := slices.IndexFunc(rows, func(r sideRow) bool { return r.key == "t:"+m.threadID })
	if i < 0 {
		i = -1
		if delta < 0 {
			i = len(rows)
		}
	}
	for j := i + delta; j >= 0 && j < len(rows); j += delta {
		if rows[j].kind == rowThread {
			m.openThread(rows[j].thread.ID)
			m.sideKey = rows[j].key
			return
		}
	}
}

// jumpToAttention opens the next thread waiting on you, then the next unread one.
func (m *model) jumpToAttention() tea.Cmd {
	rows := m.sideRows()
	start := slices.IndexFunc(rows, func(r sideRow) bool { return r.key == "t:"+m.threadID })
	now := time.Now()
	unread := func(t *p0api.Thread) bool { return t.Unread() && !t.Snoozed(now) && !t.Settled() }
	for _, want := range []func(*p0api.Thread) bool{(*p0api.Thread).NeedsYou, unread} {
		for n := 1; n <= len(rows); n++ {
			r := rows[(start+n+len(rows))%len(rows)]
			if r.kind == rowThread && r.thread.ID != m.threadID && want(r.thread) {
				m.openThread(r.thread.ID)
				m.sideKey = r.key
				return nil
			}
		}
	}
	return m.notify("Nothing needs you", false)
}

func (m *model) sideKeyPress(k string) tea.Cmd {
	rows := m.sideRows()
	i := m.sideIndex(rows)
	var row sideRow
	if i >= 0 {
		row = rows[i]
	}
	thread := row.thread
	switch k {
	case "esc", "tab", "ctrl+c":
		m.sideFocus = false
		return nil
	case "up", "k":
		m.moveSide(-1)
		return nil
	case "down", "j":
		m.moveSide(1)
		return nil
	case "enter", "l", "right":
		if row.kind == rowThread {
			m.openThread(thread.ID)
			m.sideFocus = false
		}
		m.activateRow(row)
		return nil
	case "n":
		project := m.projectID()
		if thread != nil {
			project = thread.ProjectID
		}
		if project != "" {
			m.newDraft(project)
			m.sideFocus = false
		}
		return nil
	}
	if thread == nil {
		return nil
	}
	id := thread.ID
	switch k {
	case "p":
		pin := !thread.Pinned()
		return m.run(func(ctx context.Context, api p0api.API) error { return api.SetPinned(ctx, id, pin) }, "")
	case "z":
		if thread.Snoozed(time.Now()) {
			return m.run(func(ctx context.Context, api p0api.API) error { return api.Unsnooze(ctx, id) }, "Brought back "+threadTitle(thread))
		}
		return m.snoozeDialog(thread)
	case "h":
		if thread.Hidden(time.Now()) {
			return m.run(func(ctx context.Context, api p0api.API) error { return api.Unsnooze(ctx, id) }, "Brought back "+threadTitle(thread))
		}
		return m.snooze(thread, time.Time{})
	case "s":
		settle := !thread.Settled()
		return m.run(func(ctx context.Context, api p0api.API) error { return api.SetSettled(ctx, id, settle) }, "")
	case "u":
		if thread.Unread() {
			return m.run(func(ctx context.Context, api p0api.API) error { return api.Visit(ctx, id, false) }, "")
		}
		return m.run(func(ctx context.Context, api p0api.API) error { return api.MarkUnread(ctx, id) }, "")
	case "a":
		m.moveSide(1)
		return m.run(func(ctx context.Context, api p0api.API) error { return api.SetArchived(ctx, id, true) }, "Archived "+threadTitle(thread))
	case "x":
		if !p0api.Busy(thread.Status) {
			return nil
		}
		// Servers without thread.stop only take run.interrupt, which needs the run.
		stop := m.config.Environment.Capabilities.ThreadStop
		var run *p0api.Run
		if thread.ActiveRunID != nil {
			run = &p0api.Run{ID: *thread.ActiveRunID}
		}
		if !stop && run == nil {
			return nil
		}
		return m.run(func(ctx context.Context, api p0api.API) error { return api.Interrupt(ctx, id, run, stop) }, "Stopped "+threadTitle(thread))
	}
	return nil
}

func threadTitle(t *p0api.Thread) string {
	if t.Title == "" {
		return "Untitled"
	}
	return t.Title
}

// sideGlyph says at a glance what an agent is doing.
func (m *model) sideGlyph(t *p0api.Thread) string {
	th := m.t
	switch {
	case t.NeedsYou():
		return th.bold(th.warning).Render("△")
	case p0api.Busy(t.Status):
		return th.fg(th.accent).Render(m.spin.View())
	case t.Status == "failed":
		return th.fg(th.danger).Render("✗")
	case t.Unread():
		return th.fg(th.accent).Render("•")
	}
	return " "
}

func (m *model) sideCounts() (running, waiting int) {
	for i := range m.shell.Threads {
		t := &m.shell.Threads[i]
		if t.DeletedAt != nil {
			continue
		}
		switch {
		case t.NeedsYou():
			waiting++
		case p0api.Busy(t.Status):
			running++
		}
	}
	return running, waiting
}

func (m *model) sidebarView(h int) string {
	th := m.t
	// Width counts the padding and the right border, which leave 3 columns.
	w := sidebarWidth
	inner := w - 3
	rows := m.sideRows()
	cursor := m.sideIndex(rows)

	running, waiting := m.sideCounts()
	head := th.bold(th.accent).Render("p0")
	var counts []string
	if running > 0 {
		counts = append(counts, th.fg(th.accent).Render(fmt.Sprintf("%s %d", m.spin.View(), running)))
	}
	if waiting > 0 {
		counts = append(counts, th.bold(th.warning).Render(fmt.Sprintf("△ %d", waiting)))
	}
	right := strings.Join(counts, "  ")
	head += strings.Repeat(" ", max(1, inner-lipgloss.Width(head)-lipgloss.Width(right))) + right

	lines := []string{head, ""}
	lineRows := []int{-1, -1}
	firstShelf := -1
	now := time.Now()
	for i, r := range rows {
		var line string
		switch r.kind {
		case rowGap:
		case rowNew:
			style := th.fg(th.muted)
			if m.threadID == "" {
				style = th.bold(th.accent)
			}
			label := style.Render("+ " + r.label)
			hint := th.fg(th.faint).Render("ctrl+x n")
			line = label + strings.Repeat(" ", max(1, inner-lipgloss.Width(label)-lipgloss.Width(hint))) + hint
		case rowShelf:
			if firstShelf < 0 {
				firstShelf = len(lines)
				lines, lineRows = append(lines, ""), append(lineRows, -1)
			}
			mark := "▸ "
			if m.expanded[r.key] {
				mark = "▾ "
			}
			label := th.bold(th.muted).Render(mark + strings.ToUpper(r.label))
			count := th.fg(th.faint).Render(fmt.Sprint(r.count))
			line = label + strings.Repeat(" ", max(1, inner-lipgloss.Width(label)-lipgloss.Width(count))) + count
		case rowMore:
			line = th.fg(th.faint).Render(truncate("  "+r.label, inner))
		case rowThread:
			t := r.thread
			indent := strings.Repeat("  ", r.depth)
			if r.depth > 0 {
				indent = strings.Repeat("  ", r.depth-1) + "└ "
			}
			quiet := t.Settled() || t.Snoozed(now)
			when := relTime(t.UpdatedAt)
			switch {
			case t.Hidden(now):
				when = ""
			case t.Snoozed(now):
				when = wakeLabel(*t.SnoozedUntil, now)
			case t.Settled() && t.SettledAt != nil:
				when = relTime(*t.SettledAt)
			}
			titleW := inner - 2 - lipgloss.Width(indent) - lipgloss.Width(when) - 1
			title := truncate(threadTitle(t), titleW)
			style := th.fg(th.text)
			if quiet {
				style = th.fg(th.muted)
			}
			if t.Unread() || t.NeedsYou() {
				style = style.Bold(true)
			}
			if t.ID == m.threadID {
				style = th.bold(th.accent)
			}
			pad := strings.Repeat(" ", max(1, titleW-lipgloss.Width(title)+1))
			line = indent + m.sideGlyph(t) + " " + style.Render(title) + pad + th.fg(th.faint).Render(when)
		}
		if i == cursor && m.sideFocus {
			line = lipgloss.NewStyle().Background(th.border).Width(inner).Render(line)
		}
		lines = append(lines, line)
		lineRows = append(lineRows, i)
		if r.kind == rowNew {
			lines, lineRows = append(lines, ""), append(lineRows, -1)
		}
	}
	if len(rows) == 1 {
		lines = append(lines, th.fg(th.muted).Render("No threads yet"))
		lineRows = append(lineRows, -1)
	}
	// Shelves rest at the bottom, as in the desktop sidebar, while everything fits.
	if gap := h - len(lines); firstShelf >= 0 && gap > 0 {
		pad := make([]string, gap)
		padRows := slices.Repeat([]int{-1}, gap)
		lines = slices.Insert(lines, firstShelf, pad...)
		lineRows = slices.Insert(lineRows, firstShelf, padRows...)
	}

	// Keep the highlighted row on screen.
	offset := 0
	if at := slices.Index(lineRows, cursor); at >= h {
		offset = at - h + 1
	}
	end := min(len(lines), offset+h)
	m.sideLines = append(m.sideLines[:0], lineRows[offset:end]...)
	m.sideRowsCache = rows
	body := strings.Join(lines[offset:end], "\n")
	return lipgloss.NewStyle().
		Width(w).Height(h).MaxHeight(h).Padding(0, 1).
		Border(lipgloss.NormalBorder(), false, true, false, false).BorderForeground(th.border).
		Render(body)
}

// sideClick opens what was clicked in the sidebar.
func (m *model) sideClick(y int) tea.Cmd {
	if y < 0 || y >= len(m.sideLines) || m.sideLines[y] < 0 || m.sideLines[y] >= len(m.sideRowsCache) {
		return nil
	}
	row := m.sideRowsCache[m.sideLines[y]]
	m.sideKey = row.key
	if row.kind == rowThread {
		m.openThread(row.thread.ID)
	}
	m.activateRow(row)
	return nil
}

// activateRow folds or unfolds a shelf, or pages in more settled threads.
func (m *model) activateRow(row sideRow) {
	switch row.kind {
	case rowNew:
		m.newDraft(m.projectID())
		m.sideFocus = false
	case rowShelf:
		m.expanded[row.key] = !m.expanded[row.key]
		if row.shelf == "settled" {
			m.settledMore = 0
		}
	case rowMore:
		m.settledMore += settledPage
	}
}

type threadState struct {
	busy    bool
	pending string
	status  string
}

func snapshotStates(threads []p0api.Thread) map[string]threadState {
	out := make(map[string]threadState, len(threads))
	for _, t := range threads {
		s := threadState{busy: p0api.Busy(t.Status), status: t.Status}
		if t.PendingRuntimeRequest != nil {
			s.pending = t.PendingRuntimeRequest.ID
		}
		out[t.ID] = s
	}
	return out
}

// backgroundNews reports agents in other threads that finished or started waiting on you.
// Snoozed threads stay quiet; anything that would wake one ends the snooze first.
func (m *model) backgroundNews(before map[string]threadState) tea.Cmd {
	now := time.Now()
	for i := range m.shell.Threads {
		t := &m.shell.Threads[i]
		if t.ID == m.threadID || !t.Lineage.Listed() {
			continue
		}
		was, known := before[t.ID]
		if !known {
			continue
		}
		quiet := t.Snoozed(now)
		switch {
		case t.PendingRuntimeRequest != nil && t.PendingRuntimeRequest.ID != was.pending:
			return m.notify("△ "+threadTitle(t)+" needs you · ctrl+x j", false)
		case was.busy && !p0api.Busy(t.Status) && t.Status == "failed":
			return m.notify("✗ "+threadTitle(t)+" failed", true)
		case quiet:
		case was.busy && (t.Status == "interrupted" || t.Status == "cancelled"):
			return m.notify("■ "+threadTitle(t)+" stopped", false)
		case was.busy && !p0api.Busy(t.Status):
			return m.notify("✓ "+threadTitle(t)+" finished", false)
		}
	}
	return nil
}

// markSeen moves the open thread's read watermark once its latest run is visible here.
func (m *model) markSeen(opened bool) tea.Cmd {
	t := m.shell.Thread(m.threadID)
	if t == nil || m.api == nil {
		return nil
	}
	if !opened && !t.Unread() {
		return nil
	}
	mark := m.threadID + "|"
	if t.LatestRunCompletedAt != nil {
		mark += *t.LatestRunCompletedAt
	}
	if !opened && m.seenMark == mark {
		return nil
	}
	m.seenMark = mark
	id := m.threadID
	return m.run(func(ctx context.Context, api p0api.API) error { return api.Visit(ctx, id, opened) }, "")
}
