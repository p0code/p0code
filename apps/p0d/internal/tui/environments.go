package tui

import (
	"context"
	"net/url"
	"os"
	"time"

	tea "charm.land/bubbletea/v2"

	"p0d/internal/p0api"
	"p0d/internal/rpcclient"
)

type refreshFunc = func(ctx context.Context, unauthorized bool) (url, token string, err error)

type (
	peersMsg struct {
		links []p0api.PeerLink
		err   error
	}
	switchEnvMsg struct{ env rpcclient.Environment }
)

// envChoice is a row of the environments dialog.
type envChoice struct {
	home bool
	env  rpcclient.Environment
	peer *p0api.PeerLink
}

// openEnvironments lists this machine, machines signed in to before, and the ones this
// environment links to. Picking one moves the whole client there.
func (m *model) openEnvironments() tea.Cmd {
	m.peers = nil
	m.showEnvironments()
	if m.api == nil {
		return nil
	}
	api := *m.api
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		links, err := api.PeerLinks(ctx)
		return peersMsg{links, err}
	})
}

func (m *model) showEnvironments() {
	homeLabel := m.homeLabel
	if homeLabel == "" {
		homeLabel = hostOf(m.home.url)
	}
	items := []dialogItem{{title: homeLabel, hint: hostOf(m.home.url), value: envChoice{home: true}, active: m.onHome}}
	saved := map[string]bool{}
	for _, e := range rpcclient.LoadEnvironments() {
		saved[e.ID] = true
		items = append(items, dialogItem{title: e.Label, hint: hostOf(e.URL), value: envChoice{env: e}, active: !m.onHome && m.opts.URL == e.URL})
	}
	for i := range m.peers {
		p := &m.peers[i]
		if saved[p.EnvironmentID] {
			continue
		}
		items = append(items, dialogItem{title: p.Label, detail: "linked", hint: p.Status, value: envChoice{peer: p}})
	}
	m.dialog = newDialog("Environments", items, func(it dialogItem) tea.Cmd {
		c := it.value.(envChoice)
		switch {
		case c.home:
			if !m.onHome {
				m.switchEnvironment(m.home.url, m.home.token, m.home.refresh, "")
			}
			return nil
		case c.peer != nil:
			return m.pairWithPeer(*c.peer)
		}
		m.switchEnvironment(c.env.URL, c.env.Token, nil, c.env.ID)
		return nil
	})
	m.dialog.footer = "enter switch · ctrl+d forget a saved machine"
	m.dialog.onKey = map[string]func(dialogItem) tea.Cmd{
		"ctrl+d": func(it dialogItem) tea.Cmd { return m.forgetEnvironment(it.value.(envChoice)) },
	}
}

// forgetEnvironment deletes a saved sign-in, leaving that machine first if it is open.
func (m *model) forgetEnvironment(c envChoice) tea.Cmd {
	if c.home || c.peer != nil {
		m.showEnvironments()
		return m.notify("Only machines you signed in to from here can be forgotten", true)
	}
	if err := rpcclient.ForgetEnvironment(c.env.ID); err != nil {
		return m.fail(err)
	}
	if !m.onHome && m.opts.URL == c.env.URL {
		m.switchEnvironment(m.home.url, m.home.token, m.home.refresh, "")
	}
	m.showEnvironments()
	return m.notify("Forgot "+c.env.Label, false)
}

// pairWithPeer asks this environment for a one-time credential on the linked one, signs
// in there with it and remembers the sign-in.
func (m *model) pairWithPeer(p p0api.PeerLink) tea.Cmd {
	if m.api == nil {
		return m.notify("Not connected", true)
	}
	api := *m.api
	m.toast = "Signing in to " + p.Label + "…"
	return m.scoped(func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		pairing, err := api.PairWithPeer(ctx, p.EnvironmentID)
		if err != nil {
			return toastMsg{err.Error(), true}
		}
		if pairing.Type != "credential" {
			return toastMsg{p.Label + " can't be opened from here (" + pairing.Reason + "). Pair with it directly: p0tui login <link>", true}
		}
		creds, err := rpcclient.SignInAt(ctx, pairing.URLs, pairing.EnvironmentID, pairing.Credential, clientLabel())
		if err != nil {
			return toastMsg{"Signing in to " + p.Label + ": " + err.Error(), true}
		}
		env := rpcclient.Environment{ID: pairing.EnvironmentID, Label: pairing.Label, URL: creds.URL, Token: creds.Token, ExpiresAt: creds.ExpiresAt}
		if err := rpcclient.SaveEnvironment(env); err != nil {
			return toastMsg{err.Error(), true}
		}
		return switchEnvMsg{env}
	})
}

// switchEnvironment drops everything from the current environment and connects to another.
// expect is the other environment's ID, or "" to go back to the one p0tui started on.
func (m *model) switchEnvironment(url, token string, refresh refreshFunc, expect string) {
	if m.threadCancel != nil {
		m.threadCancel()
		m.threadCancel = nil
	}
	m.env++
	m.threadGen++
	m.threadID, m.view, m.draftProject = "", nil, ""
	m.draftModel, m.draftRuntime, m.draftInteraction = nil, "", ""
	m.shell, m.shellLoaded = p0api.Shell{}, false
	m.config, m.configLoaded = p0api.Config{}, false
	m.api, m.connected, m.connErr = nil, false, ""
	m.sideKey, m.usage, m.usageCost, m.usageErr = "", nil, nil, ""
	m.peers = nil
	m.prompt = promptState{}
	m.rendered = ""
	m.opts.URL, m.onHome = url, expect == ""
	if m.onHome {
		expect = m.opts.EnvironmentID
	}
	if m.connect != nil {
		m.connect(m.env, url, token, refresh, expect)
	}
}

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return raw
}

func clientLabel() string {
	if host, _ := os.Hostname(); host != "" {
		return "p0tui on " + host
	}
	return "p0tui"
}
