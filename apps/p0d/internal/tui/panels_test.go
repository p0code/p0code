package tui

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
	"p0d/internal/rpc"
	"p0d/internal/rpcclient"
)

func dialogText(d *dialog) string {
	var b strings.Builder
	for _, it := range d.items {
		b.WriteString(it.title + " | " + it.detail + " | " + it.hint + "\n")
	}
	return b.String()
}

func TestSettingsToggleSavesAndStaysOpen(t *testing.T) {
	h := newHarness(t)
	patches := make(chan map[string]any, 4)
	h.srv.Registry().Unary("server.updateSettings", "", func(ctx context.Context, call *rpc.Call) (any, error) {
		var in struct {
			Patch map[string]any `json:"patch"`
		}
		json.Unmarshal(call.Payload, &in)
		patches <- in.Patch
		return map[string]any{}, nil
	})
	h.m.openSettings(0)
	row := 0
	for i, s := range settingRows {
		if s.title == "Guest sharing" {
			row = i
		}
	}
	h.m.dialog.cursor = row
	h.keys("enter")
	select {
	case p := <-patches:
		if p["guestSharingEnabled"] != true || len(p) != 1 {
			t.Fatalf("patch %v", p)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no settings update")
	}
	if h.m.dialog == nil || h.m.dialog.title != "Settings" || h.m.dialog.cursor != row {
		t.Fatal("settings should stay open on the same row")
	}
	if got := h.m.dialog.items[row].hint; got != "On" {
		t.Fatalf("row shows %q", got)
	}
}

func TestUsageShowsLimitsAndSpend(t *testing.T) {
	h := newHarness(t)
	h.srv.Registry().Unary("server.getUsageSummary", "", func(ctx context.Context, call *rpc.Call) (any, error) {
		return json.RawMessage(`{"buckets":[
			{"provider":"claude","model":"opus","costUsd":3,"totals":{"uncachedInputTokens":1000,"cachedInputTokens":0,"cacheCreationTokens":0,"outputTokens":500,"reasoningTokens":0}},
			{"provider":"claude","model":"opus","costUsd":0.5,"totals":{"uncachedInputTokens":500,"cachedInputTokens":0,"cacheCreationTokens":0,"outputTokens":0,"reasoningTokens":0}},
			{"provider":"codex","model":"gpt","costUsd":1,"totals":{"uncachedInputTokens":100,"cachedInputTokens":0,"cacheCreationTokens":0,"outputTokens":0,"reasoningTokens":0}}]}`), nil
	})
	h.m.config.Providers = []p0api.Provider{{InstanceID: "claude", DisplayName: "Claude", Enabled: true, UsageLimits: &p0api.UsageLimits{
		Windows: []p0api.UsageWindow{{Label: "5 hours", UsedPercent: 32}},
	}}}
	h.run(h.m.openUsage())
	h.drain()
	deadline := time.Now().Add(5 * time.Second)
	for strings.Contains(dialogText(h.m.dialog), "Reading usage") && time.Now().Before(deadline) {
		h.drain()
	}
	text := dialogText(h.m.dialog)
	for _, want := range []string{"Claude · 5 hours", "68% left", "Total |  | $4.50 · 2.1k tokens", "opus | claude | $3.50 · 2.0k"} {
		if !strings.Contains(text, want) {
			t.Fatalf("usage is missing %q:\n%s", want, text)
		}
	}
}

func TestSwitchingEnvironmentStartsClean(t *testing.T) {
	m := newModel(Options{URL: "http://home"})
	var dialed []string
	m.connect = func(env int, url, token string, refresh refreshFunc, expect string) {
		dialed = append(dialed, url+" "+token)
	}
	m.home.url, m.home.token, m.onHome = "http://home", "h", true
	shellWith(t, m, `[{"id":"a","projectId":"p1","title":"A","status":"completed","lineage":{}}]`)
	m.openThread("a")

	m.switchEnvironment("http://studio", "s", nil, "env-studio")
	if m.threadID != "" || len(m.shell.Threads) != 0 || m.onHome || m.opts.URL != "http://studio" {
		t.Fatalf("stale state after switching: thread %q, %d threads", m.threadID, len(m.shell.Threads))
	}
	m.Update(connDownMsg{unauthorized: true})
	if !m.onHome || m.signedOut {
		t.Fatal("losing another machine's sign-in should bring you home, not sign you out")
	}
	if strings.Join(dialed, ",") != "http://studio s,http://home h" {
		t.Fatalf("dialed %v", dialed)
	}
}

func TestRefusedSettingIsRolledBack(t *testing.T) {
	h := newHarness(t)
	h.srv.Registry().Unary("server.updateSettings", "", func(ctx context.Context, call *rpc.Call) (any, error) {
		return nil, errors.New("read-only")
	})
	row := slices.IndexFunc(settingRows, func(s setting) bool { return s.title == "Guest sharing" })
	h.m.openSettings(row)
	h.m.dialog.cursor = row
	h.keys("enter")
	deadline := time.Now().Add(5 * time.Second)
	for h.m.config.Settings.GuestSharingEnabled && time.Now().Before(deadline) {
		h.drain()
	}
	if h.m.config.Settings.GuestSharingEnabled || h.m.dialog.items[row].hint != "Off" {
		t.Fatal("a refused change should show the old value again")
	}
}

func TestSnoozeLooksTheThreadUpAgain(t *testing.T) {
	m := newModel(Options{})
	m.send = func(tea.Msg) {}
	shellWith(t, m, `[{"id":"a","projectId":"p1","title":"A","status":"completed","lineage":{}},{"id":"b","projectId":"p1","title":"B","status":"completed","lineage":{}}]`)
	m.snoozeDialog(&m.shell.Threads[0])
	shellWith(t, m, `[{"id":"b","projectId":"p1","title":"B","status":"completed","lineage":{}}]`)
	m.dialog.onSelect(m.dialog.items[0])
	if !strings.Contains(m.toast, "gone") {
		t.Fatalf("snoozing a removed thread: toast %q", m.toast)
	}
}

func TestForgettingTheOpenMachineGoesHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	env := rpcclient.Environment{ID: "studio", Label: "Studio", URL: "http://studio", Token: "s"}
	if err := rpcclient.SaveEnvironment(env); err != nil {
		t.Fatal(err)
	}
	m := newModel(Options{URL: "http://home"})
	var dialed []string
	m.connect = func(env int, url, token string, refresh refreshFunc, expect string) { dialed = append(dialed, url) }
	m.home.url, m.home.token, m.onHome = "http://home", "h", true
	m.switchEnvironment(env.URL, env.Token, nil, env.ID)

	m.forgetEnvironment(envChoice{env: env})
	if len(rpcclient.LoadEnvironments()) != 0 {
		t.Fatal("the saved sign-in is still there")
	}
	if !m.onHome || strings.Join(dialed, ",") != "http://studio,http://home" {
		t.Fatalf("forgetting the open machine should go home: dialed %v", dialed)
	}
	if m.dialog == nil || strings.Contains(dialogText(m.dialog), "Studio") {
		t.Fatal("the environments list should reopen without it")
	}
}
