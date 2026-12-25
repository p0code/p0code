// Package tui is a terminal client for p0code, in the spirit of opencode's TUI. It talks
// to p0d over the same /ws RPC as the web, desktop and mobile apps.
package tui

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"charm.land/bubbles/v2/spinner"
	"charm.land/bubbles/v2/textarea"
	"charm.land/bubbles/v2/viewport"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"

	"p0d/internal/p0api"
	"p0d/internal/rpcclient"
)

// Options configures a session.
type Options struct {
	URL, Token string
	// ThreadID opens this thread first.
	ThreadID string
	// Continue opens the newest thread of the current directory's project.
	Continue bool
	Cwd      string
	// EnvironmentID is what URL must still report before it gets the token; empty skips the check.
	EnvironmentID string
	// Refresh, when set, is asked for a new URL after a failed dial and for a new token
	// after the server rejects the current one.
	Refresh func(ctx context.Context, unauthorized bool) (url, token string, err error)
}

// Run starts the TUI and blocks until it quits.
func Run(opts Options) error {
	m := newModel(opts)
	p := tea.NewProgram(m)
	m.send = p.Send
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := context.CancelFunc(func() {})
	m.connect = func(env int, url, token string, refresh refreshFunc, expect string) {
		stop()
		cctx, c := context.WithCancel(ctx)
		stop = c
		send := func(msg tea.Msg) { p.Send(envMsg{env, msg}) }
		go (&connection{url: url, token: token, refresh: refresh, expect: expect, send: send}).run(cctx)
	}
	m.home.url, m.home.token, m.home.refresh, m.onHome = opts.URL, opts.Token, opts.Refresh, true
	m.connect(m.env, opts.URL, opts.Token, opts.Refresh, opts.EnvironmentID)
	final, err := p.Run()
	if fm, ok := final.(*model); ok && fm.signedOut {
		return ErrSignedOut
	}
	return err
}

// ErrSignedOut is returned after the server rejected the saved credential or the user
// signed out.
var ErrSignedOut = errors.New("signed out")

type (
	toastMsg struct {
		text  string
		isErr bool
	}
	clearToastMsg struct{ id int }
	launchedMsg   struct {
		res   *p0api.LaunchResult
		err   error
		gen   int
		title string
		text  string
	}
	leaderTimeoutMsg struct{ id int }
	// envMsg is a result from environment env. Each switch starts a new environment, and
	// results from the one it replaced, even ones already queued, are dropped.
	envMsg struct {
		env int
		msg tea.Msg
	}
)

type model struct {
	opts Options
	send func(tea.Msg)

	api       *p0api.API
	connected bool
	connErr   string
	signedOut bool

	shell        p0api.Shell
	shellLoaded  bool
	config       p0api.Config
	configLoaded bool
	started      bool

	threadID     string
	view         *p0api.ThreadView
	threadCancel context.CancelFunc
	threadGen    int
	rendered     string

	draftProject     string
	draftModel       *p0api.ModelSelection
	draftRuntime     string
	draftInteraction string
	launching        bool

	editor  textarea.Model
	vp      viewport.Model
	spin    spinner.Model
	dark    bool
	t       theme
	r       *renderer
	width   int
	height  int
	dialog  *dialog
	prompt  promptState
	suggest int

	sideOn      bool
	sideFocus   bool
	sideKey     string
	expanded    map[string]bool
	settledMore int
	peers       []p0api.PeerLink
	home        struct {
		url, token string
		refresh    refreshFunc
	}
	homeLabel     string
	onHome        bool
	connect       func(env int, url, token string, refresh refreshFunc, expect string)
	env           int
	usage         *p0api.UsageSummary
	usageCost     *p0api.ProjectCost
	usageErr      string
	sideLines     []int
	sideRowsCache []sideRow
	seenMark      string
	openedVisit   bool

	leader   bool
	leaderID int
	escAt    time.Time
	toast    string
	toastErr bool
	toastID  int

	// promptDelay is how long a new request ignores keys, and how long after the last stray one.
	promptDelay time.Duration
	// unsent is a message whose send had no answer; sending it again must not repeat it.
	unsent p0api.Message
}

func newModel(opts Options) *model {
	m := &model{opts: opts, promptDelay: time.Second, dark: true, sideOn: true, expanded: map[string]bool{}}
	m.t = newTheme(true)
	m.r = newRenderer(m.t, true)
	m.editor = textarea.New()
	m.editor.ShowLineNumbers = false
	m.editor.Prompt = ""
	m.editor.Placeholder = "Message p0code, or / for commands"
	m.editor.DynamicHeight = true
	m.editor.MinHeight = 1
	m.editor.MaxHeight = 8
	m.editor.KeyMap.InsertNewline.SetKeys("shift+enter", "alt+enter", "ctrl+j")
	m.applyEditorStyles()
	m.editor.Focus()
	m.vp = viewport.New()
	m.vp.KeyMap = viewport.KeyMap{}
	m.vp.MouseWheelEnabled = true
	m.spin = spinner.New(spinner.WithSpinner(spinner.MiniDot))
	return m
}

func (m *model) applyEditorStyles() {
	s := textarea.DefaultStyles(m.dark)
	s.Focused.CursorLine = lipgloss.NewStyle()
	s.Focused.Base = lipgloss.NewStyle()
	s.Blurred.Base = lipgloss.NewStyle()
	s.Focused.Placeholder = m.t.fg(m.t.faint)
	s.Blurred.Placeholder = m.t.fg(m.t.faint)
	m.editor.SetStyles(s)
}

func (m *model) Init() tea.Cmd {
	return tea.Batch(textarea.Blink, tea.RequestBackgroundColor, m.spin.Tick)
}

func (m *model) notify(text string, isErr bool) tea.Cmd {
	m.toastID++
	m.toast, m.toastErr = text, isErr
	id := m.toastID
	return tea.Tick(4*time.Second, func(time.Time) tea.Msg { return clearToastMsg{id} })
}

func (m *model) fail(err error) tea.Cmd {
	if err == nil {
		return nil
	}
	return m.notify(err.Error(), true)
}

// run executes a backend call off the UI goroutine and reports its error.
func (m *model) run(fn func(ctx context.Context, api p0api.API) error, ok string) tea.Cmd {
	if m.api == nil {
		return m.notify("Not connected", true)
	}
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := fn(ctx, api); err != nil {
			return toastMsg{err.Error(), true}
		}
		if ok == "" {
			return nil
		}
		return toastMsg{ok, false}
	})
}

// scoped tags cmd's result with the current environment so Update drops it after a switch.
func (m *model) scoped(cmd func() tea.Msg) tea.Cmd {
	env := m.env
	return func() tea.Msg {
		if msg := cmd(); msg != nil {
			return envMsg{env, msg}
		}
		return nil
	}
}

// --- current state -------------------------------------------------------------

func (m *model) thread() *p0api.Thread {
	if m.threadID == "" {
		return nil
	}
	if m.view != nil && m.view.Thread.ID == m.threadID {
		return &m.view.Thread
	}
	return m.shell.Thread(m.threadID)
}

func (m *model) projectID() string {
	if t := m.thread(); t != nil {
		return t.ProjectID
	}
	return m.draftProject
}

func (m *model) project() *p0api.Project { return m.shell.Project(m.projectID()) }

func (m *model) modelSelection() *p0api.ModelSelection {
	if t := m.thread(); t != nil {
		return t.ModelSelection
	}
	if m.draftModel != nil {
		return m.draftModel
	}
	return m.config.DefaultSelection(m.project())
}

func (m *model) runtimeMode() string {
	if t := m.thread(); t != nil {
		return t.RuntimeMode
	}
	if m.draftRuntime != "" {
		return m.draftRuntime
	}
	if mode := m.config.Settings.RuntimeModeFor(m.projectID()); mode != "" {
		return mode
	}
	return "full-access"
}

func (m *model) interactionMode() string {
	if t := m.thread(); t != nil && t.InteractionMode != "" {
		return t.InteractionMode
	}
	if m.draftInteraction != "" {
		return m.draftInteraction
	}
	return "default"
}

func (m *model) busy() bool {
	if m.view != nil && m.view.Thread.ID == m.threadID {
		return m.view.ActiveRun() != nil
	}
	t := m.thread()
	return t != nil && p0api.Busy(t.Status)
}

func (m *model) pending() *p0api.TurnItem {
	if m.view == nil || m.view.Thread.ID != m.threadID {
		return nil
	}
	return m.view.PendingRequest()
}

// --- navigation ------------------------------------------------------------------

func (m *model) openThread(id string) {
	if m.threadCancel != nil {
		m.threadCancel()
		m.threadCancel = nil
	}
	m.threadGen++
	m.threadID = id
	m.launching = false
	m.openedVisit = true
	m.view = &p0api.ThreadView{}
	m.rendered = ""
	m.prompt = promptState{}
	if t := m.shell.Thread(id); t != nil {
		m.draftProject = t.ProjectID
	}
	m.subscribe()
}

func (m *model) subscribe() {
	if m.api == nil || m.threadID == "" {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.threadCancel = cancel
	go subscribeThread(ctx, *m.api, m.send, m.threadID, m.threadGen)
}

func (m *model) newDraft(projectID string) {
	if m.threadCancel != nil {
		m.threadCancel()
		m.threadCancel = nil
	}
	m.threadGen++
	m.threadID = ""
	m.launching = false
	m.view = nil
	m.draftProject = projectID
	m.draftModel = nil
	m.draftRuntime = ""
	m.draftInteraction = ""
	m.prompt = promptState{}
	m.rendered = ""
}

// projectForCwd finds the project whose root contains the working directory.
func (m *model) projectForCwd() string {
	best, bestLen := "", -1
	cwd := filepath.Clean(m.opts.Cwd)
	for _, p := range m.shell.Projects {
		if p.ArchivedAt != nil || p.WorkspaceRoot == "" {
			continue
		}
		root := filepath.Clean(p.WorkspaceRoot)
		if (cwd == root || strings.HasPrefix(cwd, root+string(os.PathSeparator))) && len(root) > bestLen {
			best, bestLen = p.ID, len(root)
		}
	}
	if best != "" {
		return best
	}
	var newest *p0api.Project
	for i := range m.shell.Projects {
		p := &m.shell.Projects[i]
		if p.ArchivedAt == nil && (newest == nil || p.UpdatedAt > newest.UpdatedAt) {
			newest = p
		}
	}
	if newest != nil {
		return newest.ID
	}
	return ""
}

func (m *model) start() {
	m.started = true
	if m.opts.ThreadID != "" {
		m.openThread(m.opts.ThreadID)
		return
	}
	project := m.projectForCwd()
	if m.opts.Continue {
		for _, t := range m.shell.ListedThreads(false) {
			if project == "" || t.ProjectID == project {
				m.openThread(t.ID)
				return
			}
		}
	}
	m.newDraft(project)
}

// --- update ----------------------------------------------------------------------

func (m *model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmds []tea.Cmd
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
		m.rendered = ""
	case tea.BackgroundColorMsg:
		m.dark = msg.IsDark()
		m.t = newTheme(m.dark)
		m.r = newRenderer(m.t, m.dark)
		m.applyEditorStyles()
		m.rendered = ""
	case envMsg:
		if msg.env != m.env {
			// A stale failure is still worth seeing, but it must not touch this environment.
			if t, ok := msg.msg.(toastMsg); ok && t.isErr {
				return m, m.notify(t.text, true)
			}
			return m, nil
		}
		return m.Update(msg.msg)
	case spinner.TickMsg:
		var cmd tea.Cmd
		m.spin, cmd = m.spin.Update(msg)
		return m, cmd
	case connUpMsg:
		m.api = &msg.api
		m.connected, m.connErr = true, ""
		if msg.url != "" {
			m.opts.URL = msg.url
		}
		if m.onHome {
			// A redial may have found a new port or signed in again.
			m.home.url, m.home.token = m.opts.URL, msg.token
		}
		m.shell.Synced = false
		m.subscribe()
	case connDownMsg:
		m.api, m.connected = nil, false
		if m.threadCancel != nil {
			m.threadCancel()
			m.threadCancel = nil
		}
		if msg.unauthorized && !m.onHome {
			cmds = append(cmds, m.notify("Signed out of that environment", true))
			m.switchEnvironment(m.home.url, m.home.token, m.home.refresh, "")
			break
		}
		if msg.unauthorized {
			m.signedOut = true
			return m, tea.Quit
		}
		if msg.err != nil {
			m.connErr = msg.err.Error()
		}
	case shellMsg:
		var before map[string]threadState
		if m.started {
			before = snapshotStates(m.shell.Threads)
		}
		if err := m.shell.Apply(msg.raw); err != nil {
			cmds = append(cmds, m.fail(fmt.Errorf("shell: %w", err)))
		}
		m.shellLoaded = true
		if !m.started && m.shell.Synced {
			m.start()
		}
		if before != nil {
			cmds = append(cmds, m.backgroundNews(before))
		}
		cmds = append(cmds, m.markSeen(false))
	case configMsg:
		if err := p0api.ApplyConfig(&m.config, msg.raw); err != nil {
			cmds = append(cmds, m.fail(fmt.Errorf("config: %w", err)))
		}
		m.configLoaded = true
		if m.onHome && m.config.Environment.Label != "" {
			m.homeLabel = m.config.Environment.Label
		}
	case threadMsg:
		if msg.gen == m.threadGen && m.view != nil {
			if err := m.view.Apply(msg.raw); err != nil {
				cmds = append(cmds, m.fail(fmt.Errorf("thread: %w", err)))
			}
		}
	case streamErrMsg:
		cmds = append(cmds, m.fail(fmt.Errorf("%s: %w", msg.what, msg.err)))
	case peersMsg:
		m.peers = msg.links
		if m.dialog != nil && m.dialog.title == "Environments" {
			m.showEnvironments()
		}
	case switchEnvMsg:
		m.toast = ""
		m.switchEnvironment(msg.env.URL, msg.env.Token, nil, msg.env.ID)
	case usageMsg:
		m.usage, m.usageCost, m.usageErr = msg.summary, msg.cost, ""
		if msg.err != nil {
			m.usageErr = "Usage history isn't available: " + msg.err.Error()
		}
		if m.dialog != nil && m.dialog.title == "Usage" {
			m.showUsage()
		}
	case launchedMsg:
		// The user may have moved on while the thread was being created; then it just
		// joins the sidebar instead of pulling them back.
		here := msg.gen == m.threadGen && m.threadID == ""
		if here {
			m.launching = false
		}
		if msg.err != nil {
			if here && m.editor.Value() == "" {
				m.editor.SetValue(msg.text)
			}
			cmds = append(cmds, m.fail(msg.err))
			break
		}
		if !here {
			cmds = append(cmds, m.notify("Started "+msg.title, false))
			break
		}
		m.openThread(msg.res.ThreadID)
		if len(msg.res.Projection) > 0 {
			m.view.LoadProjection(msg.res.Projection, msg.res.Sequence)
		}
	case sendFailedMsg:
		var rejected *rpcclient.Failure
		if !errors.As(msg.err, &rejected) {
			m.unsent = msg.msg
		}
		if m.threadID == msg.msg.ThreadID && m.editor.Value() == "" {
			m.editor.SetValue(msg.msg.Text)
		}
		cmds = append(cmds, m.fail(msg.err))
	case archivedMsg:
		if msg.err != nil {
			cmds = append(cmds, m.fail(msg.err))
			break
		}
		var listed []p0api.Thread
		for _, t := range msg.threads {
			if t.Lineage.Listed() && t.DeletedAt == nil {
				listed = append(listed, t)
			}
		}
		slices.SortStableFunc(listed, func(a, b p0api.Thread) int { return strings.Compare(b.UpdatedAt, a.UpdatedAt) })
		m.openThreadList(listed, msg.projects, true)
	case projectAddedMsg:
		if msg.err != nil {
			cmds = append(cmds, m.fail(msg.err))
			break
		}
		m.newDraft(msg.id)
		cmds = append(cmds, m.notify("Project added", false))
	case toastMsg:
		cmds = append(cmds, m.notify(msg.text, msg.isErr))
	case settingsFailedMsg:
		msg.undo(&m.config.Settings)
		if m.dialog != nil && m.dialog.title == "Settings" {
			m.openSettings(m.dialog.cursor)
		}
		cmds = append(cmds, m.fail(msg.err))
	case answerFailedMsg:
		if m.prompt.requestID == msg.requestID {
			m.prompt.sent = false
		}
		cmds = append(cmds, m.fail(msg.err))
	case clearToastMsg:
		if msg.id == m.toastID {
			m.toast = ""
		}
	case leaderTimeoutMsg:
		if msg.id == m.leaderID {
			m.leader = false
		}
	case tea.MouseClickMsg:
		if mouse := msg.Mouse(); m.sidebarVisible() && mouse.X < sidebarWidth && m.dialog == nil {
			cmds = append(cmds, m.sideClick(mouse.Y))
		}
	case tea.MouseWheelMsg:
		var cmd tea.Cmd
		m.vp, cmd = m.vp.Update(msg)
		return m, cmd
	case tea.PasteMsg:
		if m.dialog != nil {
			_, cmd := m.dialog.update(msg)
			return m, cmd
		}
		var cmd tea.Cmd
		m.editor, cmd = m.editor.Update(msg)
		return m, cmd
	case tea.KeyPressMsg:
		cmds = append(cmds, m.key(msg))
	default:
		var cmd tea.Cmd
		m.editor, cmd = m.editor.Update(msg)
		cmds = append(cmds, cmd)
	}
	if m.openedVisit && m.api != nil && m.shell.Thread(m.threadID) != nil {
		m.openedVisit = false
		cmds = append(cmds, m.markSeen(true))
	}
	return m, tea.Batch(cmds...)
}

func (m *model) key(msg tea.KeyPressMsg) tea.Cmd {
	if d := m.dialog; d != nil {
		closed, cmd := d.update(msg)
		// onSelect may open the next dialog, as settings do after each change.
		if closed && m.dialog == d {
			m.dialog = nil
		}
		return cmd
	}
	k := msg.String()
	if m.leader {
		m.leader = false
		return m.leaderKey(k)
	}
	if m.sideFocus && k != "ctrl+x" && k != "ctrl+p" {
		return m.sideKeyPress(k)
	}
	switch k {
	case "alt+up":
		m.stepThread(-1)
		return nil
	case "alt+down":
		m.stepThread(1)
		return nil
	case "ctrl+c":
		if m.editor.Value() != "" {
			m.editor.Reset()
			return nil
		}
		return tea.Quit
	case "ctrl+x":
		m.leader = true
		m.leaderID++
		id := m.leaderID
		return tea.Tick(2*time.Second, func(time.Time) tea.Msg { return leaderTimeoutMsg{id} })
	case "ctrl+p":
		m.openCommands()
		return nil
	case "pgup", "pgdown", "shift+up", "shift+down":
		if m.pending() != nil && m.prompt.scrolls(k) {
			return nil
		}
	}
	switch k {
	case "pgup":
		m.vp.PageUp()
		return nil
	case "pgdown":
		m.vp.PageDown()
		return nil
	case "shift+up":
		m.vp.ScrollUp(3)
		return nil
	case "shift+down":
		m.vp.ScrollDown(3)
		return nil
	case "home", "ctrl+home":
		if m.editor.Value() == "" {
			m.vp.GotoTop()
			return nil
		}
	case "end", "ctrl+end":
		if m.editor.Value() == "" {
			m.vp.GotoBottom()
			return nil
		}
	case "esc":
		if m.suggestions() != nil {
			m.editor.Reset()
			return nil
		}
		if m.pending() != nil && m.prompt.typing {
			m.prompt.typing = false
			m.editor.Reset()
			return nil
		}
		if req := m.pending(); req != nil && req.Type == "user_input_request" {
			return m.promptKey(req, k)
		}
		if m.busy() {
			if time.Since(m.escAt) < 2*time.Second {
				m.escAt = time.Time{}
				return m.interrupt()
			}
			m.escAt = time.Now()
			return m.notify("Press esc again to interrupt", false)
		}
		return nil
	case "tab":
		if s := m.suggestions(); s != nil {
			m.editor.SetValue("/" + s[min(m.suggest, len(s)-1)].name + " ")
			m.editor.CursorEnd()
			return nil
		}
		if m.pending() == nil {
			return m.togglePlan()
		}
	}
	if req := m.pending(); req != nil && !m.prompt.typing {
		return m.promptKey(req, k)
	}
	if s := m.suggestions(); s != nil {
		switch k {
		case "up":
			m.suggest = max(0, m.suggest-1)
			return nil
		case "down":
			m.suggest = min(len(s)-1, m.suggest+1)
			return nil
		case "enter":
			value := strings.TrimSpace(m.editor.Value())
			chosen := s[min(m.suggest, len(s)-1)]
			if !strings.Contains(value, " ") && "/"+chosen.name != value {
				value = "/" + chosen.name
			}
			m.editor.Reset()
			return m.slash(value)
		}
	}
	if k == "enter" {
		return m.submit()
	}
	before := m.editor.Value()
	var cmd tea.Cmd
	m.editor, cmd = m.editor.Update(msg)
	if m.editor.Value() != before {
		m.suggest = 0
	}
	return cmd
}

func (m *model) leaderKey(k string) tea.Cmd {
	switch k {
	case "n":
		m.newDraft(m.projectID())
	case "l":
		m.openThreads(false)
	case "p":
		m.openProjects()
	case "m":
		m.openModels()
	case "r":
		m.openModes()
	case "t":
		m.r.thinking = !m.r.thinking
		m.rendered = ""
	case "d":
		m.r.details = !m.r.details
		m.rendered = ""
	case "a":
		return m.setArchived(true)
	case "e":
		m.editor.SetValue("/rename ")
		m.editor.CursorEnd()
	case "b":
		m.sideOn = !m.sideOn
		m.sideFocus = m.sideFocus && m.sideOn
	case "s":
		m.sideOn, m.sideFocus, m.sideKey = true, true, ""
	case "j":
		return m.jumpToAttention()
	case "u":
		return m.openUsage()
	case "o":
		return m.openEnvironments()
	case ",":
		m.openSettings(0)
	case "h", "?":
		m.openHelp()
	case "q":
		return tea.Quit
	}
	return nil
}

func (m *model) togglePlan() tea.Cmd {
	next := "plan"
	if m.interactionMode() == "plan" {
		next = "default"
	}
	if m.threadID == "" {
		m.draftInteraction = next
		return nil
	}
	id := m.threadID
	return m.run(func(ctx context.Context, api p0api.API) error { return api.SetInteractionMode(ctx, id, next) }, "")
}

func (m *model) interrupt() tea.Cmd {
	if m.threadID == "" {
		return nil
	}
	id := m.threadID
	var run *p0api.Run
	if m.view != nil {
		if r := m.view.ActiveRun(); r != nil {
			copied := *r
			run = &copied
		}
	}
	stop := m.config.Environment.Capabilities.ThreadStop
	return m.run(func(ctx context.Context, api p0api.API) error { return api.Interrupt(ctx, id, run, stop) }, "Interrupted")
}

type sendFailedMsg struct {
	msg p0api.Message
	err error
}

type projectAddedMsg struct {
	id  string
	err error
}

func (m *model) addProject(path string) tea.Cmd {
	if path == "" {
		path = m.opts.Cwd
	}
	if strings.HasPrefix(path, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			path = filepath.Join(home, path[2:])
		}
	}
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	if m.api == nil {
		return m.notify("Not connected", true)
	}
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		id, err := api.AddProject(ctx, filepath.Base(path), path)
		return projectAddedMsg{id, err}
	})
}

func (m *model) setArchived(archived bool) tea.Cmd {
	if m.threadID == "" {
		return nil
	}
	id := m.threadID
	msg := "Restored from archive"
	if archived {
		msg = "Archived"
	}
	return m.run(func(ctx context.Context, api p0api.API) error { return api.SetArchived(ctx, id, archived) }, msg)
}

func (m *model) submit() tea.Cmd {
	text := strings.TrimSpace(m.editor.Value())
	if text == "" {
		return nil
	}
	if req := m.pending(); req != nil && m.prompt.typing {
		m.editor.Reset()
		return m.answerCustom(req, text)
	}
	if strings.HasPrefix(text, "/") && !strings.Contains(text, "\n") {
		m.editor.Reset()
		return m.slash(text)
	}
	if m.api == nil {
		return m.notify("Not connected yet", true)
	}
	if m.threadID != "" {
		m.editor.Reset()
		msg := m.unsent
		if msg.ThreadID != m.threadID || msg.Text != text {
			msg = p0api.NewMessage(m.threadID, text)
		}
		m.unsent = p0api.Message{}
		api := *m.api
		return m.scoped(func() tea.Msg {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := api.Send(ctx, msg); err != nil {
				return sendFailedMsg{msg, err}
			}
			return nil
		})
	}
	if m.launching {
		return nil
	}
	project := m.projectID()
	if project == "" {
		m.openProjects()
		return m.notify("Choose a project first", false)
	}
	sel := m.modelSelection()
	if sel == nil {
		m.openModels()
		return m.notify("Choose a model first", false)
	}
	m.editor.Reset()
	m.launching = true
	in := p0api.LaunchInput{
		ProjectID: project, Title: truncate(firstLine(text), 80), Text: text,
		Model: *sel, RuntimeMode: m.runtimeMode(), InteractionMode: m.interactionMode(),
	}
	api, gen := *m.api, m.threadGen
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		res, err := api.Launch(ctx, in)
		return launchedMsg{res: res, err: err, gen: gen, title: in.Title, text: text}
	})
}

// --- slash commands ----------------------------------------------------------------

type command struct {
	name, args, help, key string
	run                   func(m *model, arg string) tea.Cmd
}

var commands = []command{
	{name: "new", help: "Start a new thread", key: "ctrl+x n", run: func(m *model, _ string) tea.Cmd { m.newDraft(m.projectID()); return nil }},
	{name: "add", args: "[path]", help: "Add a folder as a project", run: func(m *model, arg string) tea.Cmd { return m.addProject(arg) }},
	{name: "threads", help: "Switch thread", key: "ctrl+x l", run: func(m *model, _ string) tea.Cmd { m.openThreads(false); return nil }},
	{name: "next", help: "Jump to the next agent that needs you", key: "ctrl+x j", run: func(m *model, _ string) tea.Cmd { return m.jumpToAttention() }},
	{name: "agents", help: "Manage agents in the sidebar", key: "ctrl+x s", run: func(m *model, _ string) tea.Cmd { return m.leaderKey("s") }},
	{name: "sidebar", help: "Show or hide the sidebar", key: "ctrl+x b", run: func(m *model, _ string) tea.Cmd { return m.leaderKey("b") }},
	{name: "pin", help: "Pin or unpin this thread", run: func(m *model, _ string) tea.Cmd { return m.onThread("p") }},
	{name: "settle", help: "Settle or reactivate this thread", run: func(m *model, _ string) tea.Cmd { return m.onThread("s") }},
	{name: "snooze", help: "Snooze this thread, or bring it back", run: func(m *model, _ string) tea.Cmd { return m.onThread("z") }},
	{name: "hide", help: "Hide this thread until you bring it back", run: func(m *model, _ string) tea.Cmd { return m.onThread("h") }},
	{name: "projects", help: "Switch project", key: "ctrl+x p", run: func(m *model, _ string) tea.Cmd { m.openProjects(); return nil }},
	{name: "model", help: "Choose the model", key: "ctrl+x m", run: func(m *model, _ string) tea.Cmd { m.openModels(); return nil }},
	{name: "mode", help: "Choose how much the agent may do unasked", key: "ctrl+x r", run: func(m *model, _ string) tea.Cmd { m.openModes(); return nil }},
	{name: "plan", help: "Toggle plan mode", key: "tab", run: func(m *model, _ string) tea.Cmd { return m.togglePlan() }},
	{name: "rename", args: "<title>", help: "Rename this thread", key: "ctrl+x e", run: func(m *model, arg string) tea.Cmd {
		if m.threadID == "" || arg == "" {
			return m.notify("Usage: /rename <title> in an open thread", true)
		}
		id := m.threadID
		return m.run(func(ctx context.Context, api p0api.API) error { return api.Rename(ctx, id, arg) }, "Renamed")
	}},
	{name: "archive", help: "Archive this thread", key: "ctrl+x a", run: func(m *model, _ string) tea.Cmd { return m.setArchived(true) }},
	{name: "unarchive", help: "Restore this thread from the archive", run: func(m *model, _ string) tea.Cmd { return m.setArchived(false) }},
	{name: "archived", help: "Browse archived threads", run: func(m *model, _ string) tea.Cmd { return m.loadArchived() }},
	{name: "interrupt", help: "Stop the running turn", key: "esc esc", run: func(m *model, _ string) tea.Cmd { return m.interrupt() }},
	{name: "thinking", help: "Show or hide reasoning", key: "ctrl+x t", run: func(m *model, _ string) tea.Cmd { return m.leaderKey("t") }},
	{name: "details", help: "Show or hide full tool output", key: "ctrl+x d", run: func(m *model, _ string) tea.Cmd { return m.leaderKey("d") }},
	{name: "environments", help: "Switch to another machine", key: "ctrl+x o", run: func(m *model, _ string) tea.Cmd { return m.openEnvironments() }},
	{name: "usage", help: "Limits, spend and tokens", key: "ctrl+x u", run: func(m *model, _ string) tea.Cmd { return m.openUsage() }},
	{name: "settings", help: "Defaults and features", key: "ctrl+x ,", run: func(m *model, _ string) tea.Cmd { m.openSettings(0); return nil }},
	{name: "help", help: "Keys and commands", key: "ctrl+x h", run: func(m *model, _ string) tea.Cmd { m.openHelp(); return nil }},
	{name: "logout", help: "Forget saved sign-ins", run: func(m *model, _ string) tea.Cmd {
		if err := rpcclient.DeleteCredentials(); err != nil {
			return m.fail(err)
		}
		m.signedOut = true
		return tea.Quit
	}},
	{name: "quit", help: "Exit", key: "ctrl+c", run: func(m *model, _ string) tea.Cmd { return tea.Quit }},
}

func (m *model) suggestions() []command {
	v := m.editor.Value()
	if !strings.HasPrefix(v, "/") || strings.ContainsAny(v, " \n") {
		return nil
	}
	q := strings.ToLower(v[1:])
	var out []command
	for _, c := range commands {
		if strings.HasPrefix(c.name, q) {
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (m *model) slash(text string) tea.Cmd {
	name, arg, _ := strings.Cut(strings.TrimPrefix(text, "/"), " ")
	for _, c := range commands {
		if c.name == name {
			return c.run(m, strings.TrimSpace(arg))
		}
	}
	return m.notify("Unknown command /"+name, true)
}

// --- dialogs -------------------------------------------------------------------------

func (m *model) openCommands() {
	var items []dialogItem
	for _, c := range commands {
		items = append(items, dialogItem{title: c.help, detail: "/" + c.name, hint: c.key, value: c.name})
	}
	m.dialog = newDialog("Commands", items, func(it dialogItem) tea.Cmd {
		name := it.value.(string)
		if name == "rename" {
			m.editor.SetValue("/rename ")
			m.editor.CursorEnd()
			return nil
		}
		return m.slash("/" + name)
	})
}

func (m *model) openHelp() {
	keys := [][2]string{
		{"enter", "Send"}, {"shift+enter · ctrl+j", "New line"}, {"tab", "Toggle plan mode"},
		{"esc esc", "Interrupt the running turn"}, {"pgup · pgdown · wheel", "Scroll"},
		{"ctrl+p", "Commands"}, {"ctrl+x n", "New thread"}, {"ctrl+x l", "Threads"},
		{"ctrl+x s", "Manage agents in the sidebar"}, {"ctrl+x j", "Next agent that needs you"},
		{"alt+up · alt+down", "Previous or next thread"}, {"ctrl+x b", "Show or hide the sidebar"},
		{"sidebar: p s z h", "Pin, settle, snooze, hide"},
		{"sidebar: u a x n", "Read, archive, stop, new"},
		{"sidebar: enter", "Open, or fold a shelf"},
		{"ctrl+x p", "Projects"}, {"ctrl+x m", "Model"}, {"ctrl+x r", "Mode"},
		{"ctrl+x u", "Usage"}, {"ctrl+x ,", "Settings"}, {"ctrl+x o", "Other machines"},
		{"ctrl+x t", "Reasoning"}, {"ctrl+x d", "Tool output"}, {"ctrl+x a", "Archive thread"},
		{"ctrl+c", "Clear input, then quit"},
	}
	var items []dialogItem
	for _, k := range keys {
		items = append(items, dialogItem{title: k[1], hint: k[0]})
	}
	m.dialog = newDialog("Keys", items, func(dialogItem) tea.Cmd { return nil })
}

func relTime(iso string) string {
	t, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		return ""
	}
	d := time.Since(t)
	switch {
	case d < time.Minute:
		return "now"
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	case d < 24*time.Hour:
		return fmt.Sprintf("%dh", int(d.Hours()))
	case d < 30*24*time.Hour:
		return fmt.Sprintf("%dd", int(d.Hours()/24))
	}
	return t.Format("Jan 2")
}

func (m *model) threadGlyph(t *p0api.Thread) string {
	switch {
	case t.PendingRuntimeRequest != nil:
		return "△"
	case p0api.Busy(t.Status):
		return "●"
	case t.Status == "failed":
		return "✗"
	}
	return ""
}

type archivedMsg struct {
	threads  []p0api.Thread
	projects []p0api.Project
	err      error
}

func (m *model) loadArchived() tea.Cmd {
	if m.api == nil {
		return m.notify("Not connected", true)
	}
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		threads, projects, err := api.ArchivedThreads(ctx)
		return archivedMsg{threads, projects, err}
	})
}

func (m *model) openThreads(archived bool) {
	m.openThreadList(m.shell.ListedThreads(archived), nil, archived)
}

func (m *model) openThreadList(threads []p0api.Thread, extraProjects []p0api.Project, archived bool) {
	var items []dialogItem
	for _, t := range threads {
		project := ""
		if p := m.shell.Project(t.ProjectID); p != nil {
			project = p.Title
		}
		for _, p := range extraProjects {
			if project == "" && p.ID == t.ProjectID {
				project = p.Title
			}
		}
		title := t.Title
		if title == "" {
			title = "Untitled"
		}
		items = append(items, dialogItem{
			title: title, detail: project, hint: strings.TrimSpace(m.threadGlyph(&t) + " " + relTime(t.UpdatedAt)),
			value: t.ID, active: t.ID == m.threadID,
		})
	}
	name, verb, archive := "Threads", "ctrl+a archive", true
	if archived {
		name, verb, archive = "Archived threads", "ctrl+a restore", false
	}
	m.dialog = newDialog(name, items, func(it dialogItem) tea.Cmd { m.openThread(it.value.(string)); return nil })
	m.dialog.footer = "enter open · " + verb
	m.dialog.onKey = map[string]func(dialogItem) tea.Cmd{
		"ctrl+a": func(it dialogItem) tea.Cmd {
			id := it.value.(string)
			done := "Archived"
			if !archive {
				done = "Restored from archive"
			}
			return m.run(func(ctx context.Context, api p0api.API) error { return api.SetArchived(ctx, id, archive) }, done)
		},
	}
}

func (m *model) openProjects() {
	var items []dialogItem
	for _, p := range m.shell.Projects {
		if p.ArchivedAt != nil {
			continue
		}
		items = append(items, dialogItem{title: p.Title, detail: p.WorkspaceRoot, value: p.ID, active: p.ID == m.projectID()})
	}
	m.dialog = newDialog("Projects", items, func(it dialogItem) tea.Cmd { m.newDraft(it.value.(string)); return nil })
}

func (m *model) openModels() {
	items := m.modelItems(m.modelSelection())
	m.dialog = newDialog("Model", items, func(it dialogItem) tea.Cmd {
		sel := it.value.(p0api.ModelSelection)
		if m.threadID == "" {
			m.draftModel = &sel
			return nil
		}
		id := m.threadID
		return m.run(func(ctx context.Context, api p0api.API) error { return api.SetModel(ctx, id, sel) }, "")
	})
}

func (m *model) modelItems(current *p0api.ModelSelection) []dialogItem {
	var items []dialogItem
	for _, p := range m.config.Providers {
		if !p.Usable() {
			continue
		}
		for _, mod := range p.Models {
			name := mod.Name
			if name == "" {
				name = mod.Slug
			}
			active := current != nil && current.InstanceID == p.InstanceID && current.Model == mod.Slug
			items = append(items, dialogItem{title: name, detail: p.Name(), value: p0api.ModelSelection{InstanceID: p.InstanceID, Model: mod.Slug}, active: active})
		}
	}
	return items
}

var modeHelp = map[string]string{
	"approval-required": "Ask before commands and edits",
	"auto-accept-edits": "Edit freely, ask before commands",
	"auto":              "Ask only for risky actions",
	"full-access":       "Never ask",
}

func (m *model) openModes() {
	allowed := map[string]bool{}
	if sel := m.modelSelection(); sel != nil {
		if p, ok := m.config.Provider(sel.InstanceID); ok {
			for _, mode := range p.SupportedRuntimeMode {
				allowed[mode] = true
			}
		}
	}
	var items []dialogItem
	for _, mode := range p0api.RuntimeModes {
		if len(allowed) > 0 && !allowed[mode] {
			continue
		}
		items = append(items, dialogItem{title: mode, detail: modeHelp[mode], value: mode, active: mode == m.runtimeMode()})
	}
	m.dialog = newDialog("Mode", items, func(it dialogItem) tea.Cmd {
		mode := it.value.(string)
		if m.threadID == "" {
			m.draftRuntime = mode
			return nil
		}
		id := m.threadID
		return m.run(func(ctx context.Context, api p0api.API) error { return api.SetRuntimeMode(ctx, id, mode) }, "")
	})
}

// onThread runs a sidebar action on the open thread.
func (m *model) onThread(key string) tea.Cmd {
	if m.threadID == "" {
		return nil
	}
	saved := m.sideKey
	m.sideKey = "t:" + m.threadID
	defer func() { m.sideKey = saved }()
	return m.sideKeyPress(key)
}

func (m *model) sidebarVisible() bool {
	return (m.sideOn && m.width >= 90) || (m.sideFocus && m.width >= 60)
}

// lastError is the open thread's failure text. Only the shell carries it; a loaded
// thread view's AppThread has no status fields.
func (m *model) lastError() string {
	if t := m.shell.Thread(m.threadID); t != nil && t.LastError != nil {
		return *t.LastError
	}
	return ""
}
