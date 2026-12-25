package p0api

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"p0d/internal/rpcclient"
)

// NewID returns a random UUIDv4, the format web clients use for thread, message and
// command ids.
func NewID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// API wraps a socket with the orchestration calls the terminal client makes.
type API struct{ C *rpcclient.Client }

// Command dispatches one orchestration command. The command's commandId is filled in.
func (a API) Command(ctx context.Context, command map[string]any) error {
	if command["commandId"] == nil {
		command["commandId"] = NewID()
	}
	return a.C.Call(ctx, "orchestration.dispatchCommand", command, nil)
}

type LaunchInput struct {
	ProjectID       string
	Title           string
	Text            string
	Model           ModelSelection
	RuntimeMode     string
	InteractionMode string
}

type LaunchResult struct {
	ThreadID   string          `json:"threadId"`
	Projection json.RawMessage `json:"projection"`
	Sequence   int64           `json:"sequence"`
}

// Launch creates a thread in the project root and starts its first turn.
func (a API) Launch(ctx context.Context, in LaunchInput) (*LaunchResult, error) {
	var out LaunchResult
	err := a.C.Call(ctx, "orchestration.launchThread", map[string]any{
		"commandId":         NewID(),
		"creationSource":    "web",
		"threadId":          NewID(),
		"projectId":         in.ProjectID,
		"title":             in.Title,
		"generateTitle":     true,
		"modelSelection":    in.Model,
		"runtimeMode":       in.RuntimeMode,
		"interactionMode":   in.InteractionMode,
		"workspaceStrategy": map[string]string{"type": "root"},
		"initialMessage":    map[string]any{"messageId": NewID(), "text": in.Text, "attachments": []any{}},
	}, &out)
	return &out, err
}

// Message is one message to send. Sending the same one twice delivers it once.
type Message struct{ ThreadID, Text, ID, CommandID string }

func NewMessage(threadID, text string) Message {
	return Message{ThreadID: threadID, Text: text, ID: NewID(), CommandID: NewID()}
}

// Send starts a turn, or queues/steers it when one is running (the server decides).
func (a API) Send(ctx context.Context, m Message) error {
	return a.Command(ctx, map[string]any{
		"commandId":      m.CommandID,
		"type":           "message.dispatch",
		"createdBy":      "user",
		"creationSource": "web",
		"threadId":       m.ThreadID,
		"messageId":      m.ID,
		"text":           m.Text,
		"attachments":    []any{},
		"dispatchMode":   map[string]string{"type": "start_immediately"},
		"deliveryIntent": "auto",
	})
}

// Interrupt stops the thread's running turn.
func (a API) Interrupt(ctx context.Context, threadID string, run *Run, threadStop bool) error {
	if threadStop || run == nil {
		return a.Command(ctx, map[string]any{"type": "thread.stop", "threadId": threadID})
	}
	return a.Command(ctx, map[string]any{"type": "run.interrupt", "threadId": threadID, "runId": run.ID, "holdQueue": true})
}

func (a API) Approve(ctx context.Context, threadID, requestID, decision string) error {
	return a.Command(ctx, map[string]any{"type": "runtime-request.respond", "threadId": threadID, "requestId": requestID, "decision": decision})
}

func (a API) Answer(ctx context.Context, threadID, requestID string, answers map[string]any) error {
	return a.Command(ctx, map[string]any{"type": "runtime-request.respond", "threadId": threadID, "requestId": requestID, "answers": answers})
}

func (a API) DismissQuestion(ctx context.Context, threadID, requestID string) error {
	return a.Command(ctx, map[string]any{"type": "thread.user-input.dismiss", "threadId": threadID, "requestId": requestID})
}

func (a API) SetRuntimeMode(ctx context.Context, threadID, mode string) error {
	return a.Command(ctx, map[string]any{"type": "thread.runtime-mode.set", "threadId": threadID, "runtimeMode": mode})
}

func (a API) SetInteractionMode(ctx context.Context, threadID, mode string) error {
	return a.Command(ctx, map[string]any{"type": "thread.interaction-mode.set", "threadId": threadID, "interactionMode": mode})
}

func (a API) SetModel(ctx context.Context, threadID string, model ModelSelection) error {
	return a.Command(ctx, map[string]any{"type": "thread.model-selection.set", "threadId": threadID, "modelSelection": model})
}

func (a API) Rename(ctx context.Context, threadID, title string) error {
	return a.Command(ctx, map[string]any{"type": "thread.metadata.update", "threadId": threadID, "title": title})
}

func (a API) SetArchived(ctx context.Context, threadID string, archived bool) error {
	kind := "thread.unarchive"
	if archived {
		kind = "thread.archive"
	}
	return a.Command(ctx, map[string]any{"type": kind, "threadId": threadID})
}

func (a API) Config(ctx context.Context) (*Config, error) {
	var c Config
	return &c, a.C.Call(ctx, "server.getConfig", nil, &c)
}

// UpdateSettings applies a partial settings change; the new settings arrive on the
// config stream.
func (a API) UpdateSettings(ctx context.Context, patch map[string]any) error {
	return a.C.Call(ctx, "server.updateSettings", map[string]any{"patch": patch}, nil)
}

// UsageSummary reads spend and tokens for the last days, ending today in tz.
func (a API) UsageSummary(ctx context.Context, days int, now time.Time) (*UsageSummary, error) {
	var out UsageSummary
	in := map[string]any{
		"sinceDay": now.AddDate(0, 0, 1-days).Format(time.DateOnly),
		"untilDay": now.Format(time.DateOnly),
		"timeZone": now.Location().String(),
	}
	if in["timeZone"] == "Local" {
		in["timeZone"] = localZone()
	}
	return &out, a.C.Call(ctx, "server.getUsageSummary", in, &out)
}

// ProjectCost is what a project, and optionally one of its threads, has cost so far.
func (a API) ProjectCost(ctx context.Context, projectID, threadID string) (*ProjectCost, error) {
	in := map[string]any{"projectId": projectID}
	if threadID != "" {
		in["threadId"] = threadID
	}
	var out ProjectCost
	return &out, a.C.Call(ctx, "server.getProjectCost", in, &out)
}

// localZone names this machine's IANA zone; Go reports it only as "Local".
func localZone() string {
	if tz := os.Getenv("TZ"); tz != "" {
		return tz
	}
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.Index(target, "zoneinfo/"); i >= 0 {
			return target[i+len("zoneinfo/"):]
		}
	}
	return "UTC"
}

// ConfigEvent is one subscribeServerConfig item.
type ConfigEvent struct {
	Type    string          `json:"type"`
	Config  *Config         `json:"config"`
	Payload json.RawMessage `json:"payload"`
}

// ApplyConfig folds a subscribeServerConfig item into c.
func ApplyConfig(c *Config, raw json.RawMessage) error {
	var ev ConfigEvent
	if err := json.Unmarshal(raw, &ev); err != nil {
		return err
	}
	switch ev.Type {
	case "snapshot":
		if ev.Config != nil {
			*c = *ev.Config
		}
	case "providerStatuses":
		var p struct {
			Providers []Provider `json:"providers"`
		}
		if err := json.Unmarshal(ev.Payload, &p); err != nil {
			return err
		}
		c.Providers = p.Providers
	case "settingsUpdated":
		var p struct {
			Settings Settings `json:"settings"`
		}
		if err := json.Unmarshal(ev.Payload, &p); err != nil {
			return err
		}
		c.Settings = p.Settings
	}
	return nil
}

// AddProject registers a folder on the backend's host as a project and returns its id.
func (a API) AddProject(ctx context.Context, title, workspaceRoot string) (string, error) {
	id := NewID()
	return id, a.C.Call(ctx, "projects.mutate", map[string]any{
		"type": "project.create", "commandId": NewID(), "projectId": id,
		"title": title, "workspaceRoot": workspaceRoot,
	}, nil)
}

// ArchivedThreads lists archived threads, which the shell stream leaves out.
func (a API) ArchivedThreads(ctx context.Context) ([]Thread, []Project, error) {
	var out struct {
		Threads  []Thread  `json:"threads"`
		Projects []Project `json:"projects"`
	}
	err := a.C.Call(ctx, "orchestration.getArchivedShellSnapshot", nil, &out)
	return out.Threads, out.Projects, err
}

func (a API) SetPinned(ctx context.Context, threadID string, pinned bool) error {
	kind := "thread.unpin"
	if pinned {
		kind = "thread.pin"
	}
	return a.Command(ctx, map[string]any{"type": kind, "threadId": threadID})
}

// Snooze hides a thread until wake; an empty wake hides it until the user brings it back.
func (a API) Snooze(ctx context.Context, threadID string, wake time.Time) error {
	cmd := map[string]any{"type": "thread.snooze", "threadId": threadID}
	if !wake.IsZero() {
		cmd["snoozedUntil"] = wake.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return a.Command(ctx, cmd)
}

// Unsnooze brings a snoozed or hidden thread back now.
func (a API) Unsnooze(ctx context.Context, threadID string) error {
	return a.Command(ctx, map[string]any{"type": "thread.unsnooze", "threadId": threadID, "reason": "user"})
}

// SetSettled files a finished thread away, or brings it back to the active list.
func (a API) SetSettled(ctx context.Context, threadID string, settled bool) error {
	if settled {
		return a.Command(ctx, map[string]any{"type": "thread.settle", "threadId": threadID})
	}
	return a.Command(ctx, map[string]any{"type": "thread.unsettle", "threadId": threadID, "reason": "user"})
}

// Visit moves the thread's read watermark, which every client shares.
func (a API) Visit(ctx context.Context, threadID string, opened bool) error {
	cmd := map[string]any{"type": "thread.visit", "threadId": threadID, "visitedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z")}
	if opened {
		cmd["opened"] = true
	}
	return a.Command(ctx, cmd)
}

func (a API) MarkUnread(ctx context.Context, threadID string) error {
	return a.Command(ctx, map[string]any{"type": "thread.mark-unread", "threadId": threadID})
}

// PeerLink is another environment this one links to.
type PeerLink struct {
	EnvironmentID string  `json:"environmentId"`
	Label         string  `json:"label"`
	Status        string  `json:"status"`
	LastError     *string `json:"lastError"`
}

// PeerLinks lists linked environments with their reachability, or just their names when
// this session may not read access settings.
func (a API) PeerLinks(ctx context.Context) ([]PeerLink, error) {
	var out struct {
		Links []PeerLink `json:"links"`
	}
	if err := a.C.Call(ctx, "peerLinks.list", map[string]any{}, &out); err == nil {
		return out.Links, nil
	}
	err := a.C.Call(ctx, "peerLinks.names", map[string]any{}, &out)
	return out.Links, err
}

// PeerPairing is a one-time credential the linked environment minted for this client.
type PeerPairing struct {
	Type          string   `json:"type"`
	EnvironmentID string   `json:"environmentId"`
	Label         string   `json:"label"`
	URLs          []string `json:"urls"`
	Credential    string   `json:"credential"`
	Reason        string   `json:"reason"`
}

func (a API) PairWithPeer(ctx context.Context, environmentID string) (*PeerPairing, error) {
	var out PeerPairing
	return &out, a.C.Call(ctx, "peerLinks.pairClient", map[string]any{"environmentId": environmentID}, &out)
}
