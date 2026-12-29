package tui

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"

	"p0d/internal/p0api"
)

func shellWith(t *testing.T, m *model, threads string) {
	t.Helper()
	m.shell = p0api.Shell{}
	err := m.shell.Apply(json.RawMessage(`{"kind":"snapshot","snapshot":{"snapshotSequence":1,
		"projects":[{"id":"p1","title":"Alpha","updatedAt":"2026-01-01T00:00:00.000Z"},{"id":"p2","title":"Beta","updatedAt":"2026-01-01T00:00:00.000Z"}],
		"threads":` + threads + `,"archivedThreads":[]}}`))
	if err != nil {
		t.Fatal(err)
	}
}

func rowKeys(rows []sideRow) string {
	var keys []string
	for _, r := range rows {
		keys = append(keys, strings.Repeat(">", r.depth)+r.key)
	}
	return strings.Join(keys, " ")
}

func TestSidebarSectionsFollowTheApp(t *testing.T) {
	m := newModel(Options{})
	shellWith(t, m, `[
		{"id":"old","projectId":"p1","title":"Old","status":"completed","createdAt":"2026-03-01T00:00:00.000Z","settledAt":"2026-03-02T00:00:00.000Z","lineage":{}},
		{"id":"done","projectId":"p1","title":"Done","status":"completed","createdAt":"2026-03-01T00:00:00.000Z","settledOverride":"settled","settledAt":"2026-03-02T00:00:00.000Z","lineage":{}},
		{"id":"run","projectId":"p1","title":"Running","status":"running","createdAt":"2026-03-05T00:00:00.000Z","lineage":{}},
		{"id":"kid","projectId":"p1","title":"Explore","status":"running","lineage":{"parentThreadId":"run","relationshipToParent":"subagent"}},
		{"id":"idlekid","projectId":"p1","title":"Done kid","status":"completed","lineage":{"parentThreadId":"run","relationshipToParent":"subagent"}},
		{"id":"pin","projectId":"p2","title":"Pinned","status":"completed","pinnedAt":"2026-01-01T00:00:00.000Z","lineage":{}},
		{"id":"ask","projectId":"p2","title":"Asking","status":"waiting","createdAt":"2026-03-07T00:00:00.000Z","pendingRuntimeRequest":{"id":"r1","kind":"user_input","createdAt":"2026-03-07T00:00:00.000Z"},"lineage":{}},
		{"id":"snz","projectId":"p1","title":"Later","status":"completed","settledOverride":"settled","snoozedUntil":"2099-01-01T00:00:00.000Z","snoozedAt":"2026-03-01T00:00:00.000Z","lineage":{}},
		{"id":"later","projectId":"p1","title":"Ask later","status":"waiting","snoozedUntil":"2099-01-01T00:00:00.000Z","snoozedAt":"2026-03-03T00:00:00.000Z","pendingRuntimeRequest":{"id":"r2","kind":"user_input","createdAt":"2026-03-02T00:00:00.000Z"},"lineage":{}},
		{"id":"woke","projectId":"p1","title":"Woke","status":"waiting","createdAt":"2026-03-08T00:00:00.000Z","snoozedUntil":"2099-01-01T00:00:00.000Z","snoozedAt":"2026-03-01T00:00:00.000Z","pendingRuntimeRequest":{"id":"r3","kind":"command"},"lineage":{}},
		{"id":"hid","projectId":"p1","title":"Hidden","status":"completed","snoozedUntil":"9999-12-31T00:00:00.000Z","snoozedAt":"2026-03-01T00:00:00.000Z","lineage":{}},
		{"id":"gone","projectId":"p1","title":"Archived","status":"completed","archivedAt":"2026-03-01T00:00:00.000Z","lineage":{}}]`)
	want := "new t:pin gap t:woke t:ask t:old s:working s:snoozed s:settled"
	if got := rowKeys(m.sideRows()); got != want {
		t.Fatalf("rows\n got %s\nwant %s", got, want)
	}
	for _, shelf := range []string{"working", "snoozed", "settled"} {
		m.expanded["s:"+shelf] = true
	}
	want = "new t:pin gap t:woke t:ask t:old s:working t:run >t:kid s:snoozed t:snz t:later t:hid s:settled t:done"
	if got := rowKeys(m.sideRows()); got != want {
		t.Fatalf("unfolded\n got %s\nwant %s", got, want)
	}
	clear(m.expanded)
	m.threadID = "hid"
	if got := rowKeys(m.sideRows()); !strings.Contains(got, "s:snoozed t:hid s:settled") {
		t.Fatalf("a folded shelf should keep the open thread: %s", got)
	}
	if running, waiting := m.sideCounts(); running != 2 || waiting != 3 {
		t.Fatalf("counts %d %d", running, waiting)
	}
	m.activateRow(m.sideRows()[0])
	if m.threadID != "" {
		t.Fatalf("New thread should open a draft, still on %q", m.threadID)
	}
}

func TestSettledShelfPages(t *testing.T) {
	m := newModel(Options{})
	var threads []string
	for i := range 40 {
		threads = append(threads, fmt.Sprintf(`{"id":"s%02d","projectId":"p1","title":"T","status":"completed","settledOverride":"settled","settledAt":"2026-03-%02dT00:00:00.000Z","lineage":{}}`, i, i%28+1))
	}
	shellWith(t, m, "["+strings.Join(threads, ",")+"]")
	m.activateRow(sideRow{kind: rowShelf, key: "s:settled", shelf: "settled"})
	rows := m.sideRows()
	if n := len(rows); n != 2+10+1 || rows[n-1].label != "Show 25 more" {
		t.Fatalf("first page: %d rows, last %q", n, rows[n-1].label)
	}
	m.activateRow(rows[len(rows)-1])
	rows = m.sideRows()
	if n := len(rows); n != 2+35+1 || rows[n-1].label != "Show 5 more" {
		t.Fatalf("second page: %d rows, last %q", n, rows[n-1].label)
	}
}

func TestSnoozeChoices(t *testing.T) {
	wed := time.Date(2026, 3, 4, 10, 0, 0, 0, time.Local)
	var got []string
	for _, c := range snoozeChoices(nil, wed) {
		got = append(got, c.label+"@"+whenLabel(c.wake, wed))
	}
	want := "In 1 hour@11:00 In 3 hours@13:00 This evening@18:00 Tomorrow@Thu 09:00 Next week@Mon 09:00"
	if strings.Join(got[:5], " ") != want || len(got) != 6 || !strings.HasPrefix(got[5], "Until I bring it back@") {
		t.Fatalf("choices\n got %v\nwant %s, then Until I bring it back", got, want)
	}
	evening := time.Date(2026, 3, 4, 19, 0, 0, 0, time.Local)
	for _, c := range snoozeChoices(nil, evening) {
		if c.label == "This evening" {
			t.Fatal("a time already passed today is left out")
		}
	}
	for _, until := range []string{"9999-12-30T00:00:00.000Z", p0api.OpenEndedSnooze} {
		if got := wakeLabel(until, time.Now()); got != "∞" {
			t.Fatalf("wakeLabel(%s) = %s", until, got)
		}
	}
	if got := wakeLabel("2026-03-04T12:30:00Z", time.Date(2026, 3, 4, 10, 0, 0, 0, time.UTC)); got != "3h" {
		t.Fatalf("wake label %q", got)
	}
}

func TestJumpPrefersWaitingThenUnread(t *testing.T) {
	m := newModel(Options{})
	shellWith(t, m, `[
		{"id":"a","projectId":"p1","title":"A","status":"completed","updatedAt":"2026-03-09T00:00:00.000Z","latestRunCompletedAt":"2026-03-09T00:00:00.000Z","lastVisitedAt":"2026-03-01T00:00:00.000Z","lineage":{}},
		{"id":"b","projectId":"p1","title":"B","status":"waiting","pendingRuntimeRequest":{"id":"r","kind":"command"},"createdAt":"2026-03-08T00:00:00.000Z","updatedAt":"2026-03-08T00:00:00.000Z","lineage":{}},
		{"id":"c","projectId":"p1","title":"C","status":"completed","updatedAt":"2026-03-07T00:00:00.000Z","latestRunCompletedAt":"2026-03-07T00:00:00.000Z","lastVisitedAt":"2026-03-08T00:00:00.000Z","lineage":{}}]`)
	m.jumpToAttention()
	if m.threadID != "b" {
		t.Fatalf("expected the waiting thread, got %q", m.threadID)
	}
	m.shell.Thread("b").PendingRuntimeRequest = nil
	m.shell.Thread("b").Status = "completed"
	m.jumpToAttention()
	if m.threadID != "a" {
		t.Fatalf("expected the unread thread, got %q", m.threadID)
	}
	m.stepThread(1)
	if m.threadID != "b" {
		t.Fatalf("alt+down went to %q", m.threadID)
	}
}

func TestBackgroundNews(t *testing.T) {
	m := newModel(Options{})
	shellWith(t, m, `[
		{"id":"open","projectId":"p1","title":"Open","status":"running","lineage":{}},
		{"id":"bg","projectId":"p1","title":"Builder","status":"running","lineage":{}}]`)
	m.threadID = "open"
	before := snapshotStates(m.shell.Threads)
	m.shell.Thread("bg").PendingRuntimeRequest = &p0api.PendingRequest{ID: "r1"}
	m.backgroundNews(before)
	if !strings.Contains(m.toast, "Builder needs you") {
		t.Fatalf("toast %q", m.toast)
	}
	before = snapshotStates(m.shell.Threads)
	m.shell.Thread("bg").PendingRuntimeRequest = nil
	m.shell.Thread("bg").Status = "completed"
	m.backgroundNews(before)
	if !strings.Contains(m.toast, "Builder finished") {
		t.Fatalf("toast %q", m.toast)
	}
	before = snapshotStates(m.shell.Threads)
	m.shell.Thread("open").Status = "completed"
	m.toast = ""
	m.backgroundNews(before)
	if m.toast != "" {
		t.Fatalf("the open thread should not toast: %q", m.toast)
	}
}

func TestSidebarActionsDispatch(t *testing.T) {
	h := newHarness(t)
	shellWith(t, h.m, `[{"id":"t1","projectId":"p1","title":"Demo","status":"running","activeRunId":"r1","updatedAt":"2026-03-01T00:00:00.000Z","lineage":{}}]`)
	h.m.config.Environment.Capabilities.ThreadStop = true
	h.m.sideOn, h.m.sideFocus, h.m.sideKey = true, true, "t:t1"
	h.m.expanded["s:working"] = true
	for key, want := range map[string]string{"p": "thread.pin", "s": "thread.settle", "x": "thread.stop", "h": "thread.snooze"} {
		h.keys(key)
		cmd := h.command()
		if cmd["type"] != want || cmd["threadId"] != "t1" {
			t.Fatalf("%s: %v", key, cmd)
		}
		if _, timed := cmd["snoozedUntil"]; key == "h" && timed {
			t.Fatalf("hide must not set a wake time: %v", cmd)
		}
	}
	// A server without thread.stop takes run.interrupt for the active run.
	h.m.config.Environment.Capabilities.ThreadStop = false
	h.keys("x")
	if cmd := h.command(); cmd["type"] != "run.interrupt" || cmd["runId"] != "r1" {
		t.Fatalf("x without thread.stop: %v", cmd)
	}
	screen := h.screen()
	if !strings.Contains(screen, "WORKING") || !strings.Contains(screen, "Demo") {
		t.Fatalf("sidebar missing:\n%s", screen)
	}
}

func TestSidebarClickOpensThread(t *testing.T) {
	m := newModel(Options{})
	m.send = func(tea.Msg) {}
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 30})
	shellWith(t, m, `[
		{"id":"a","projectId":"p1","title":"First","status":"completed","updatedAt":"2026-03-09T00:00:00.000Z","lineage":{}},
		{"id":"b","projectId":"p1","title":"Second","status":"completed","updatedAt":"2026-03-08T00:00:00.000Z","lineage":{}}]`)
	lines := strings.Split(ansi.Strip(m.View().Content), "\n")
	y := slices.IndexFunc(lines, func(l string) bool { return strings.Contains(l, "Second") })
	m.Update(tea.MouseClickMsg{X: 4, Y: y, Button: tea.MouseLeft})
	if m.threadID != "b" {
		t.Fatalf("click on line %d opened %q", y, m.threadID)
	}
}

func TestLaunchFinishingElsewhereKeepsYouPut(t *testing.T) {
	m := newModel(Options{})
	shellWith(t, m, `[{"id":"a","projectId":"p1","title":"A","status":"completed","updatedAt":"2026-03-09T00:00:00.000Z","lineage":{}}]`)

	m.newDraft("p1")
	m.launching = true
	gen := m.threadGen
	m.Update(launchedMsg{res: &p0api.LaunchResult{ThreadID: "new"}, gen: gen, title: "Fix parser"})
	if m.threadID != "new" || m.launching {
		t.Fatalf("staying on the draft should open the thread: %q launching=%v", m.threadID, m.launching)
	}

	m.newDraft("p1")
	m.launching = true
	gen = m.threadGen
	m.openThread("a")
	m.Update(launchedMsg{res: &p0api.LaunchResult{ThreadID: "other"}, gen: gen, title: "Fix parser"})
	if m.threadID != "a" {
		t.Fatalf("moved away, got pulled to %q", m.threadID)
	}
	if m.toast != "Started Fix parser" {
		t.Fatalf("toast %q", m.toast)
	}
}
