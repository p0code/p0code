package tui

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"

	"p0d/internal/authtest"
	"p0d/internal/p0api"
	"p0d/internal/rpc"
	"p0d/internal/rpcclient"
	"p0d/internal/server"
)

func TestMain(m *testing.M) {
	os.Setenv("P0CODE_SECRET_BACKEND", "file")
	os.Exit(m.Run())
}

// harness runs a real p0d whose dispatchCommand records commands instead of running them.
type harness struct {
	t        *testing.T
	m        *model
	commands chan map[string]any
	results  chan tea.Msg
	srv      *server.Server
}

func newHarness(t *testing.T) *harness {
	home := authtest.New(t)
	home.AddSession(t, "s1", "tui", authtest.AllScopes, "")
	srv, err := server.Start(server.Config{Home: home.Dir, Host: "127.0.0.1", Version: "test", Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	commands := make(chan map[string]any, 8)
	srv.Registry().Unary("orchestration.dispatchCommand", "orchestration:operate", func(ctx context.Context, call *rpc.Call) (any, error) {
		var cmd map[string]any
		json.Unmarshal(call.Payload, &cmd)
		commands <- cmd
		return map[string]any{"sequence": 1, "status": "completed"}, nil
	})
	client, err := rpcclient.Dial(t.Context(), srv.URL(), home.SessionToken("s1", "tui", time.Hour, ""), "tui")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)

	m := newModel(Options{URL: srv.URL(), Cwd: "/w/demo"})
	m.send = func(tea.Msg) {}
	m.promptDelay = 0
	h := &harness{t: t, m: m, commands: commands, results: make(chan tea.Msg, 64), srv: srv}
	h.update(tea.WindowSizeMsg{Width: 100, Height: 30})
	h.update(connUpMsg{api: p0api.API{C: client}})
	return h
}

// update applies msg after the results of earlier commands. Commands run in the
// background like Bubble Tea runs them, so timers never block the test.
func (h *harness) update(msg tea.Msg) {
	h.drain()
	_, cmd := h.m.Update(msg)
	h.run(cmd)
	h.drain()
}

func (h *harness) run(cmd tea.Cmd) {
	if cmd != nil {
		go func() { h.results <- cmd() }()
	}
}

func (h *harness) drain() {
	deadline := time.After(10 * time.Millisecond)
	for {
		select {
		case msg := <-h.results:
			switch msg := msg.(type) {
			case tea.BatchMsg:
				for _, c := range msg {
					h.run(c)
				}
			case nil:
			default:
				_, cmd := h.m.Update(msg)
				h.run(cmd)
			}
		case <-deadline:
			return
		}
	}
}

func (h *harness) keys(keys ...string) {
	for _, k := range keys {
		var msg tea.KeyPressMsg
		switch k {
		case "enter":
			msg = tea.KeyPressMsg{Code: tea.KeyEnter}
		case "down":
			msg = tea.KeyPressMsg{Code: tea.KeyDown}
		case "space":
			msg = tea.KeyPressMsg{Code: tea.KeySpace, Text: " "}
		case "esc":
			msg = tea.KeyPressMsg{Code: tea.KeyEscape}
		default:
			msg = tea.KeyPressMsg{Code: rune(k[0]), Text: k}
		}
		h.update(msg)
	}
}

func (h *harness) typeText(s string) {
	for _, r := range s {
		h.update(tea.KeyPressMsg{Code: r, Text: string(r)})
	}
}

func (h *harness) command() map[string]any {
	select {
	case cmd := <-h.commands:
		return cmd
	case <-time.After(5 * time.Second):
		h.t.Fatal("no command was dispatched")
		return nil
	}
}

func (h *harness) showThread(items string) {
	h.m.openThread("t1")
	err := h.m.view.Apply(json.RawMessage(`{"kind":"snapshot","snapshotSequence":1,"projection":{
		"thread":{"id":"t1","projectId":"p1","title":"Demo","status":"waiting","runtimeMode":"approval-required"},
		"runs":[{"id":"r1","ordinal":1,"status":"waiting"}],
		"runtimeRequests":[{"id":"req1","status":"pending"}],
		"visibleTurnItems":` + items + `}}`))
	if err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) screen() string {
	return ansi.Strip(h.m.View().Content)
}

func TestApprovalSendsChosenDecision(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[
		{"position":0,"item":{"id":"u","type":"user_message","runId":"r1","text":"clean up"}},
		{"position":1,"item":{"id":"a","type":"approval_request","runId":"r1","requestId":"req1","requestKind":"command","prompt":"rm -rf build","status":"waiting"}}]`)
	screen := h.screen()
	for _, want := range []string{"Permission required · command", "rm -rf build", "Allow for this session", "clean up"} {
		if !strings.Contains(screen, want) {
			t.Fatalf("screen lacks %q:\n%s", want, screen)
		}
	}
	h.keys("down", "down", "enter")
	cmd := h.command()
	if cmd["type"] != "runtime-request.respond" || cmd["decision"] != "acceptForSession" || cmd["requestId"] != "req1" || cmd["commandId"] == "" {
		t.Fatalf("command: %v", cmd)
	}
}

func (h *harness) noCommand() {
	h.t.Helper()
	select {
	case cmd := <-h.commands:
		h.t.Fatalf("unexpected command: %v", cmd)
	case <-time.After(50 * time.Millisecond):
	}
}

func approval(prompt string) string {
	text, _ := json.Marshal(prompt)
	return `[{"position":0,"item":{"id":"a","type":"approval_request","runId":"r1","requestId":"req1","requestKind":"command","prompt":` + string(text) + `,"status":"waiting"}}]`
}

func TestTypingDoesNotAnswerAnApproval(t *testing.T) {
	h := newHarness(t)
	h.showThread(approval("make deploy"))
	h.keys("enter") // nothing is chosen yet
	h.noCommand()

	h.m.promptDelay = time.Hour
	h.showThread(approval("make deploy"))
	h.typeText("no, use option 1 k")
	h.keys("enter", "1", "enter")
	h.noCommand()
}

func TestLongApprovalIsReadToTheEndBeforeItIsAllowed(t *testing.T) {
	for name, prompt := range map[string]string{
		"lines": strings.Repeat("echo step\n", 60) + "echo LAST",
		"wraps": strings.Repeat("echo step; ", 400) + "echo LAST",
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.showThread(approval(prompt))
			for range 40 {
				screen := h.screen()
				if n := strings.Count(screen, "\n") + 1; n > 30 {
					t.Fatalf("%d rows on a 30 row screen", n)
				}
				if !strings.Contains(screen, "Allow once") || !strings.Contains(screen, "Deny") {
					t.Fatalf("choices are off the screen:\n%s", screen)
				}
				if strings.Contains(screen, "echo LAST") {
					h.keys("1")
					if cmd := h.command(); cmd["decision"] != "accept" {
						t.Fatalf("command: %v", cmd)
					}
					return
				}
				h.keys("1")
				h.noCommand()
				h.update(tea.KeyPressMsg{Code: tea.KeyPgDown})
			}
			t.Fatal("the end of the request was never shown")
		})
	}
}

func TestLongApprovalCanBeDeniedUnread(t *testing.T) {
	h := newHarness(t)
	h.showThread(approval(strings.Repeat("echo step\n", 60)))
	h.screen()
	h.keys("3")
	if cmd := h.command(); cmd["decision"] != "decline" {
		t.Fatalf("command: %v", cmd)
	}
}

func TestUnansweredSendIsRetriedAsTheSameMessage(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[]`)
	h.typeText("hello")
	h.keys("enter")
	first := h.command()
	msg := p0api.Message{ThreadID: "t1", Text: "hello", ID: first["messageId"].(string), CommandID: first["commandId"].(string)}
	h.update(sendFailedMsg{msg, rpcclient.ErrClosed})
	h.keys("enter")
	if again := h.command(); again["messageId"] != msg.ID || again["commandId"] != msg.CommandID || again["text"] != "hello" {
		t.Fatalf("retry: %v, want %v", again, msg)
	}
	// The server refused this one, so sending it again is a new message.
	h.update(sendFailedMsg{msg, &rpcclient.Failure{Message: "refused"}})
	h.keys("enter")
	if third := h.command(); third["messageId"] == msg.ID || third["commandId"] == msg.CommandID {
		t.Fatal("a refused message was sent again under the same ID")
	}
}

func TestThreadsFollowTheProjectsMode(t *testing.T) {
	h := newHarness(t)
	err := json.Unmarshal([]byte(`{"defaultRuntimeMode":"full-access","activeAccountProfileId":"work",
		"accountProfiles":[{"id":"work","defaultRuntimeMode":"auto"}],
		"projectSettingsOverrides":{"p1":{"defaultRuntimeMode":"approval-required"}}}`), &h.m.config.Settings)
	if err != nil {
		t.Fatal(err)
	}
	for project, want := range map[string]string{"p1": "approval-required", "p2": "auto"} {
		h.m.draftProject = project
		if got := h.m.runtimeMode(); got != want {
			t.Errorf("%s starts in %q, want %q", project, got, want)
		}
	}
}

func TestThreadOpensWithItemsThisVersionCannotRead(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[
		{"position":0,"item":{"id":"u","type":"user_message","runId":"r1","text":"hand it over"}},
		{"position":1,"item":{"id":"h","type":"handoff_request","runId":"r1","title":"Handoff","failure":"no such machine"}},
		{"position":2,"item":{"id":"n","type":"later_kind","runId":"r1","steps":"changed"}},
		{"position":3,"item":{"id":"e","type":"error","runId":"r1","failure":{"message":"it broke"}}}]`)
	screen := h.screen()
	for _, want := range []string{"hand it over", "Handoff", "it broke"} {
		if !strings.Contains(screen, want) {
			t.Errorf("screen lacks %q:\n%s", want, screen)
		}
	}
}

func TestPagingAnEmptyDialogKeepsTheCursorValid(t *testing.T) {
	h := newHarness(t)
	h.m.openCommands()
	h.typeText("zzzzzz")
	h.update(tea.KeyPressMsg{Code: tea.KeyPgDown})
	h.keys("enter")
	if h.m.dialog == nil {
		t.Fatal("nothing matched, so nothing should have been picked")
	}
}

func TestQuestionsCollectAnswers(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[{"position":0,"item":{"id":"q","type":"user_input_request","runId":"r1","requestId":"req1","status":"waiting","questions":[
		{"id":"lang","header":"Language","question":"Which language?","options":[{"label":"Go","description":"fast"},{"label":"Rust","description":"safe"}]},
		{"id":"tools","header":"Tools","question":"Which tools?","multiSelect":true,"options":[{"label":"lint","description":"x"},{"label":"test","description":"y","value":"tests"}]},
		{"id":"name","header":"Name","question":"Project name?","allowCustomAnswer":true,"options":[]}]}}]`)
	if !strings.Contains(h.screen(), "Which language?") {
		t.Fatalf("first question missing:\n%s", h.screen())
	}
	h.keys("2")                               // Rust
	h.keys("space", "down", "space", "enter") // lint + tests
	if !strings.Contains(h.screen(), "Project name?") {
		t.Fatalf("third question missing:\n%s", h.screen())
	}
	h.keys("enter") // "Type your own answer"
	h.typeText("demo")
	h.keys("enter")
	cmd := h.command()
	answers, _ := cmd["answers"].(map[string]any)
	tools, _ := answers["tools"].([]any)
	if answers["lang"] != "Rust" || len(tools) != 2 || tools[1] != "tests" || answers["name"] != "demo" {
		t.Fatalf("answers: %v", cmd)
	}
}

func TestSlashRename(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[]`)
	h.typeText("/rename Better title")
	h.keys("enter")
	cmd := h.command()
	if cmd["type"] != "thread.metadata.update" || cmd["title"] != "Better title" || cmd["threadId"] != "t1" {
		t.Fatalf("command: %v", cmd)
	}
	if h.m.editor.Value() != "" {
		t.Fatal("editor was not cleared")
	}
}

func TestSendInExistingThread(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[]`)
	h.typeText("hello")
	h.keys("enter")
	cmd := h.command()
	if cmd["type"] != "message.dispatch" || cmd["text"] != "hello" || cmd["createdBy"] != "user" {
		t.Fatalf("command: %v", cmd)
	}
}

func TestFailedAnswerCanBeSentAgain(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[{"position":0,"item":{"id":"q","type":"user_input_request","runId":"r1","requestId":"req1","status":"waiting","questions":[
		{"id":"tools","header":"Tools","question":"Which tools?","multiSelect":true,"options":[{"label":"lint"},{"label":"test"}]}]}}]`)
	h.keys("enter")
	h.command()
	h.update(toastMsg{"settings failed", true})
	if !h.m.prompt.sent {
		t.Fatal("an unrelated failure must not re-arm an answer in flight")
	}
	h.update(answerFailedMsg{"req1", errors.New("offline")})
	if h.m.prompt.sent || !strings.Contains(h.screen(), "Which tools?") {
		t.Fatalf("the question should be back after its answer failed:\n%s", h.screen())
	}
	h.keys("space", "enter")
	if cmd := h.command(); cmd["type"] != "runtime-request.respond" {
		t.Fatalf("retry: %v", cmd)
	}
}

func TestEscapeDismissesQuestion(t *testing.T) {
	h := newHarness(t)
	h.showThread(`[{"position":0,"item":{"id":"q","type":"user_input_request","runId":"r1","requestId":"req1","status":"waiting","questions":[
		{"id":"lang","header":"Language","question":"Which language?","options":[{"label":"Go"}]}]}}]`)
	h.keys("esc")
	if cmd := h.command(); cmd["type"] != "thread.user-input.dismiss" || cmd["requestId"] != "req1" {
		t.Fatalf("esc: %v", cmd)
	}
}

func TestLoadedThreadShowsShellStatus(t *testing.T) {
	h := newHarness(t)
	shellWith(t, h.m, `[{"id":"t1","projectId":"p1","title":"Demo","status":"failed","lastError":"provider crashed","contextUsage":{"usedTokens":50,"maxTokens":200},"lineage":{}}]`)
	h.showThread(`[{"position":0,"item":{"id":"u","type":"user_message","runId":"r1","text":"hi"}}]`)
	h.m.view.Runs[0].Status = "failed"
	if label, _ := h.m.contextLabel(); label != "25% context" {
		t.Fatalf("context label %q", label)
	}
	h.m.rendered = ""
	if !strings.Contains(h.screen(), "provider crashed") {
		t.Fatalf("the failure banner is missing:\n%s", h.screen())
	}
}

func TestResultsFromAPreviousEnvironmentAreDropped(t *testing.T) {
	m := newModel(Options{URL: "http://home"})
	m.connect = func(int, string, string, refreshFunc, string) {}
	old := m.env
	m.switchEnvironment("http://studio", "s", nil, "env-studio")
	m.newDraft("studio-project")
	m.Update(envMsg{old, projectAddedMsg{id: "home-project"}})
	m.Update(envMsg{old, connUpMsg{url: "http://home"}})
	if m.draftProject != "studio-project" || m.api != nil || m.opts.URL != "http://studio" {
		t.Fatalf("a late result from the old environment applied: draft %q, url %q", m.draftProject, m.opts.URL)
	}
	m.Update(envMsg{m.env, projectAddedMsg{id: "studio-2"}})
	if m.draftProject != "studio-2" {
		t.Fatal("a result from the current environment was dropped")
	}
}
