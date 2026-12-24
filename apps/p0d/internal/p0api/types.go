// Package p0api holds the slice of p0code's orchestration contracts
// (packages/contracts/src/orchestrationV2.ts) that the terminal client reads and writes.
// Fields it does not use are left out; unknown fields and item types are ignored.
package p0api

import (
	"cmp"
	"encoding/json"
	"slices"
	"time"
)

type ModelSelection struct {
	InstanceID string          `json:"instanceId"`
	Model      string          `json:"model"`
	Options    json.RawMessage `json:"options,omitempty"`
}

// UnmarshalJSON also accepts the legacy "provider" key in place of "instanceId".
func (m *ModelSelection) UnmarshalJSON(b []byte) error {
	var raw struct {
		InstanceID string          `json:"instanceId"`
		Provider   string          `json:"provider"`
		Model      string          `json:"model"`
		Options    json.RawMessage `json:"options"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	m.InstanceID = raw.InstanceID
	if m.InstanceID == "" {
		m.InstanceID = raw.Provider
	}
	m.Model, m.Options = raw.Model, raw.Options
	return nil
}

type Project struct {
	ID                    string          `json:"id"`
	Title                 string          `json:"title"`
	WorkspaceRoot         string          `json:"workspaceRoot"`
	DefaultModelSelection *ModelSelection `json:"defaultModelSelection"`
	ArchivedAt            *string         `json:"archivedAt"`
	UpdatedAt             string          `json:"updatedAt"`
}

type Lineage struct {
	ParentThreadID       string `json:"parentThreadId"`
	RelationshipToParent string `json:"relationshipToParent"`
	SideChat             bool   `json:"sideChat"`
	WorkflowStep         bool   `json:"workflowStep"`
}

// Listed mirrors isListedThreadLineage: subagents, side chats and workflow steps live
// inside their parent, never in thread lists.
func (l Lineage) Listed() bool {
	return l.RelationshipToParent != "subagent" && !l.SideChat && !l.WorkflowStep
}

type PendingRequest struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	CreatedAt string `json:"createdAt"`
}

type VisibleMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type Thread struct {
	ID                    string          `json:"id"`
	ProjectID             string          `json:"projectId"`
	Title                 string          `json:"title"`
	ModelSelection        *ModelSelection `json:"modelSelection"`
	RuntimeMode           string          `json:"runtimeMode"`
	InteractionMode       string          `json:"interactionMode"`
	Branch                *string         `json:"branch"`
	WorktreePath          *string         `json:"worktreePath"`
	Status                string          `json:"status"`
	ActiveRunID           *string         `json:"activeRunId"`
	PendingRuntimeRequest *PendingRequest `json:"pendingRuntimeRequest"`
	LatestVisibleMessage  *VisibleMessage `json:"latestVisibleMessage"`
	LastError             *string         `json:"lastError"`
	Lineage               Lineage         `json:"lineage"`
	CreatedAt             string          `json:"createdAt"`
	UpdatedAt             string          `json:"updatedAt"`
	ArchivedAt            *string         `json:"archivedAt"`
	DeletedAt             *string         `json:"deletedAt"`
	PinnedAt              *string         `json:"pinnedAt"`
	LastVisitedAt         *string         `json:"lastVisitedAt"`
	LatestRunCompletedAt  *string         `json:"latestRunCompletedAt"`
	SettledAt             *string         `json:"settledAt"`
	SettledOverride       *string         `json:"settledOverride"`
	SnoozedUntil          *string         `json:"snoozedUntil"`
	SnoozedAt             *string         `json:"snoozedAt"`
	UnsettledAt           *string         `json:"unsettledAt"`
	PinOrderKey           *string         `json:"pinOrderKey"`
	ActivityRunStatus     *string         `json:"activityRunStatus"`
	PendingGuestMessages  int             `json:"pendingGuestMessageCount"`
	LatestRunRequestedAt  *string         `json:"latestRunRequestedAt"`
	LatestRunStartedAt    *string         `json:"latestRunStartedAt"`
	LatestUserMessageAt   *string         `json:"latestUserMessageAt"`
	LatestUserAuthoredAt  *string         `json:"latestUserAuthoredMessageAt"`
	ContextUsage          *ContextUsage   `json:"contextUsage"`
}

func parseTime(s *string) (time.Time, bool) {
	if s == nil || *s == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, *s)
	return t, err == nil
}

func (t *Thread) NeedsYou() bool { return t.PendingRuntimeRequest != nil }

func (t *Thread) Pinned() bool { return t.PinnedAt != nil }

// Unread mirrors the web's rule: a run finished after the thread was last visited.
func (t *Thread) Unread() bool {
	if Busy(t.Status) {
		return false
	}
	done, ok := parseTime(t.LatestRunCompletedAt)
	if !ok {
		return false
	}
	seen, ok := parseTime(t.LastVisitedAt)
	return !ok || done.After(seen)
}

// Settled is the user's (or auto-settle's) explicit filing; settledAt alone is history.
func (t *Thread) Settled() bool {
	return t.SettledOverride != nil && *t.SettledOverride == "settled"
}

// OpenEndedSnooze is how "hide until I bring it back" is stored, so every reader that
// checks snoozedUntil > now treats a hidden thread as snoozed.
const OpenEndedSnooze = "9999-12-31T00:00:00.000Z"

// Snoozed mirrors effectiveSnoozed in packages/client-runtime: a snooze that has not
// reached its wake time and that nothing has cut short.
func (t *Thread) Snoozed(now time.Time) bool {
	until, ok := parseTime(t.SnoozedUntil)
	return ok && until.After(now) && !t.raisedHand()
}

// Hidden is a snooze with no wake time.
func (t *Thread) Hidden(now time.Time) bool {
	return t.Snoozed(now) && *t.SnoozedUntil == OpenEndedSnooze
}

// raisedHand mirrors threadRaisedHandWhileSnoozed: a request for the user or a fresh
// failure ends a snooze early. A question that was already pending when the thread was
// snoozed means "ask me later" and does not.
func (t *Thread) raisedHand() bool {
	snoozedAt, snoozedOK := parseTime(t.SnoozedAt)
	if r := t.PendingRuntimeRequest; r != nil {
		if r.Kind != "user_input" || !snoozedOK {
			return true
		}
		asked, ok := parseTime(&r.CreatedAt)
		if !ok || asked.After(snoozedAt) {
			return true
		}
	}
	if t.PendingGuestMessages > 0 {
		return true
	}
	if t.Status == "failed" {
		failed, ok := parseTime(t.LatestRunCompletedAt)
		return !snoozedOK || !ok || failed.After(snoozedAt)
	}
	return false
}

// Working mirrors isThreadWorking for the wire shell: a run or background activity is
// going and nothing is waiting on the user.
func (t *Thread) Working() bool {
	if t.NeedsYou() || t.PendingGuestMessages > 0 || t.Status == "failed" {
		return false
	}
	return Busy(t.Status) || t.ActivityRunStatus != nil
}

// Busy reports a thread whose turn is still in progress.
func Busy(status string) bool {
	switch status {
	case "preparing", "queued", "starting", "running", "waiting":
		return true
	}
	return false
}

type Run struct {
	ID      string `json:"id"`
	Ordinal int    `json:"ordinal"`
	Status  string `json:"status"`
}

type RuntimeRequest struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Status string `json:"status"`
}

type Question struct {
	ID       string `json:"id"`
	Header   string `json:"header"`
	Question string `json:"question"`
	Options  []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
		Value       string `json:"value"`
	} `json:"options"`
	MultiSelect       bool `json:"multiSelect"`
	AllowCustomAnswer bool `json:"allowCustomAnswer"`
}

type ApprovalOption struct {
	Decision string `json:"decision"`
	Label    string `json:"label"`
	Warning  string `json:"warning"`
}

// TurnItem is the union of turn item types, flattened. Type says which fields apply.
type TurnItem struct {
	ID           string `json:"id"`
	Type         string `json:"type"`
	RunID        string `json:"runId"`
	ParentItemID string `json:"parentItemId"`
	Title        string `json:"title"`
	Status       string `json:"status"`
	UpdatedAt    string `json:"updatedAt"`

	Text      string `json:"text"`
	Streaming bool   `json:"streaming"`
	Phase     string `json:"phase"`
	Markdown  string `json:"markdown"`
	Message   string `json:"message"`

	Input         json.RawMessage `json:"input"`
	Output        json.RawMessage `json:"output"`
	OutputOmitted bool            `json:"outputOmitted"`
	ExitCode      *int            `json:"exitCode"`
	ToolName      string          `json:"toolName"`

	FileName  string `json:"fileName"`
	Additions *int   `json:"additions"`
	Deletions *int   `json:"deletions"`
	DiffStr   string `json:"diffStr"`

	Pattern  string   `json:"pattern"`
	Patterns []string `json:"patterns"`

	RequestID   string           `json:"requestId"`
	RequestKind string           `json:"requestKind"`
	Prompt      string           `json:"prompt"`
	Reason      string           `json:"reason"`
	Options     []ApprovalOption `json:"options"`
	Questions   []Question       `json:"questions"`

	Steps []struct {
		Text   string `json:"text"`
		Status string `json:"status"`
	} `json:"steps"`
	Failure *Failure `json:"failure"`
}

// Failure is an object on error items and plain text on handoff and link requests.
type Failure struct {
	Message string `json:"message"`
	Class   string `json:"class"`
}

func (f *Failure) UnmarshalJSON(raw []byte) error {
	if json.Unmarshal(raw, &f.Message) == nil {
		return nil
	}
	type object Failure
	return json.Unmarshal(raw, (*object)(f))
}

// StringField decodes a raw JSON value that is usually a string (command input and
// output); other JSON is returned as compact text.
func StringField(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return string(raw)
}

type Model struct {
	Slug      string `json:"slug"`
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
	IsDefault bool   `json:"isDefault"`
}

type Provider struct {
	InstanceID           string       `json:"instanceId"`
	Driver               string       `json:"driver"`
	DisplayName          string       `json:"displayName"`
	Enabled              bool         `json:"enabled"`
	Installed            bool         `json:"installed"`
	Status               string       `json:"status"`
	Models               []Model      `json:"models"`
	SupportedRuntimeMode []string     `json:"supportedRuntimeModes"`
	UsageLimits          *UsageLimits `json:"usageLimits"`
}

// UsageLimits is a provider account's rate-limit windows, as the provider reports them.
type UsageLimits struct {
	CheckedAt   string        `json:"checkedAt"`
	Windows     []UsageWindow `json:"windows"`
	Unavailable *struct {
		Reason  string `json:"reason"`
		Message string `json:"message"`
	} `json:"unavailable"`
}

type UsageWindow struct {
	ID          string  `json:"id"`
	Kind        string  `json:"kind"`
	Label       string  `json:"label"`
	UsedPercent float64 `json:"usedPercent"`
	ResetsAt    *string `json:"resetsAt"`
}

// ContextUsage is the latest context-window fill of a thread.
type ContextUsage struct {
	UsedTokens int `json:"usedTokens"`
	MaxTokens  int `json:"maxTokens"`
}

// UsageSummary is server.getUsageSummary: spend and tokens per day, provider and model.
type UsageSummary struct {
	Buckets []UsageBucket `json:"buckets"`
}

type UsageBucket struct {
	Day      string  `json:"day"`
	Provider string  `json:"provider"`
	Model    string  `json:"model"`
	CostUSD  float64 `json:"costUsd"`
	Sessions int     `json:"sessions"`
	Totals   struct {
		Uncached      int `json:"uncachedInputTokens"`
		Cached        int `json:"cachedInputTokens"`
		CacheCreation int `json:"cacheCreationTokens"`
		Output        int `json:"outputTokens"`
		Reasoning     int `json:"reasoningTokens"`
	} `json:"totals"`
}

// Tokens is every token the bucket processed.
func (b UsageBucket) Tokens() int {
	t := b.Totals
	return t.Uncached + t.Cached + t.CacheCreation + t.Output
}

type Cost struct {
	CostUSD float64 `json:"costUsd"`
	Partial bool    `json:"partial"`
}

type ProjectCost struct {
	Project Cost  `json:"project"`
	Thread  *Cost `json:"thread"`
}

func (p Provider) Name() string {
	if p.DisplayName != "" {
		return p.DisplayName
	}
	return p.InstanceID
}

// Usable is a provider a turn can start on.
func (p Provider) Usable() bool {
	return p.Enabled && p.Installed && p.Status != "disabled" && p.Status != "error" && len(p.Models) > 0
}

type Settings struct {
	DefaultModelSelection *ModelSelection `json:"defaultModelSelection"`
	DefaultRuntimeMode    string          `json:"defaultRuntimeMode"`
	SnoozePresets         []SnoozePreset  `json:"snoozePresets"`

	AccountProfiles          []threadDefaults          `json:"accountProfiles"`
	ActiveAccountProfileID   string                    `json:"activeAccountProfileId"`
	ProjectSettingsOverrides map[string]threadDefaults `json:"projectSettingsOverrides"`

	DefaultThreadEnvMode       *string  `json:"defaultThreadEnvMode"`
	SidebarAutoSettleAfterDays *float64 `json:"sidebarAutoSettleAfterDays"`
	KeepAwakeWhileAgentsWork   bool     `json:"keepAwakeWhileAgentsWork"`
	SnoozeLimitedThreads       bool     `json:"snoozeLimitedThreads"`
	AutoResumeLimitedThreads   bool     `json:"autoResumeLimitedThreads"`
	PromptSuggestionsEnabled   bool     `json:"promptSuggestionsEnabled"`
	GuestSharingEnabled        bool     `json:"guestSharingEnabled"`
	LinkedEnvironmentsEnabled  bool     `json:"linkedEnvironmentsEnabled"`
	WorkflowsEnabled           bool     `json:"workflowsEnabled"`
}

// threadDefaults is what an account profile or a project sets for new threads; empty inherits.
type threadDefaults struct {
	ID                    string          `json:"id"`
	DefaultModelSelection *ModelSelection `json:"defaultModelSelection"`
	DefaultRuntimeMode    string          `json:"defaultRuntimeMode"`
}

func (s *Settings) activeProfile() threadDefaults {
	for _, p := range s.AccountProfiles {
		if s.ActiveAccountProfileID != "" && p.ID == s.ActiveAccountProfileID {
			return p
		}
	}
	return threadDefaults{}
}

// RuntimeModeFor resolves a project's mode as resolveProjectSettings in packages/shared does.
func (s *Settings) RuntimeModeFor(projectID string) string {
	return cmp.Or(s.ProjectSettingsOverrides[projectID].DefaultRuntimeMode, s.activeProfile().DefaultRuntimeMode, s.DefaultRuntimeMode)
}

// SnoozePreset is one entry of the user's snooze menu: a duration, or a time on a day
// ("today", "tomorrow" or a weekday name).
type SnoozePreset struct {
	Kind    string `json:"kind"`
	Minutes int    `json:"minutes"`
	Day     string `json:"day"`
	Time    string `json:"time"`
}

// DefaultSnoozePresets is DEFAULT_SNOOZE_PRESETS in packages/contracts/src/settings.ts.
var DefaultSnoozePresets = []SnoozePreset{
	{Kind: "after", Minutes: 60},
	{Kind: "after", Minutes: 180},
	{Kind: "at", Day: "today", Time: "18:00"},
	{Kind: "at", Day: "tomorrow", Time: "09:00"},
	{Kind: "at", Day: "monday", Time: "09:00"},
}

type Config struct {
	Providers   []Provider `json:"providers"`
	Settings    Settings   `json:"settings"`
	Environment struct {
		Label        string `json:"label"`
		Capabilities struct {
			ThreadStop bool `json:"threadStop"`
		} `json:"capabilities"`
	} `json:"environment"`
}

func (c *Config) Provider(instanceID string) (Provider, bool) {
	i := slices.IndexFunc(c.Providers, func(p Provider) bool { return p.InstanceID == instanceID })
	if i < 0 {
		return Provider{}, false
	}
	return c.Providers[i], true
}

// ModelLabel names a selection for display, e.g. "Claude · Opus 4.5".
func (c *Config) ModelLabel(sel *ModelSelection) string {
	if sel == nil {
		return "no model"
	}
	p, ok := c.Provider(sel.InstanceID)
	if !ok {
		return sel.InstanceID + " · " + sel.Model
	}
	for _, m := range p.Models {
		if m.Slug == sel.Model {
			name := m.ShortName
			if name == "" {
				name = m.Name
			}
			return p.Name() + " · " + name
		}
	}
	return p.Name() + " · " + sel.Model
}

// DefaultSelection picks the project default, then the active profile's, then the settings
// default, then the first
// usable provider's default model.
func (c *Config) DefaultSelection(project *Project) *ModelSelection {
	usable := func(sel *ModelSelection) bool {
		if sel == nil {
			return false
		}
		p, ok := c.Provider(sel.InstanceID)
		return ok && p.Usable()
	}
	var candidates []*ModelSelection
	if project != nil {
		candidates = append(candidates, c.Settings.ProjectSettingsOverrides[project.ID].DefaultModelSelection, project.DefaultModelSelection)
	}
	candidates = append(candidates, c.Settings.activeProfile().DefaultModelSelection, c.Settings.DefaultModelSelection)
	for _, sel := range candidates {
		if usable(sel) {
			return sel
		}
	}
	for _, p := range c.Providers {
		if !p.Usable() {
			continue
		}
		model := p.Models[0]
		for _, m := range p.Models {
			if m.IsDefault {
				model = m
				break
			}
		}
		return &ModelSelection{InstanceID: p.InstanceID, Model: model.Slug}
	}
	return nil
}

// RuntimeModes in the order the UI cycles them.
var RuntimeModes = []string{"approval-required", "auto-accept-edits", "auto", "full-access"}
