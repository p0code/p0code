package p0api

import (
	"encoding/json"
	"slices"
	"strings"
)

// Shell is the project and thread lists, kept current from orchestration.subscribeShell.
// It mirrors packages/client-runtime/src/state/shellReducer.ts.
type Shell struct {
	Projects []Project
	Threads  []Thread
	Archived []Thread
	Sequence int64
	Synced   bool
}

type shellItem struct {
	Kind     string `json:"kind"`
	Sequence int64  `json:"sequence"`
	Snapshot *struct {
		SnapshotSequence int64     `json:"snapshotSequence"`
		Projects         []Project `json:"projects"`
		Threads          []Thread  `json:"threads"`
		ArchivedThreads  []Thread  `json:"archivedThreads"`
	} `json:"snapshot"`
	ResolvedRoots json.RawMessage `json:"resolvedRepositoryIdentityRoots"`
	Project       *Project        `json:"project"`
	ProjectID     string          `json:"projectId"`
	Location      string          `json:"location"`
	Thread        *Thread         `json:"thread"`
	ThreadID      string          `json:"threadId"`
}

func upsert[T any](list []T, item T, id func(T) string) []T {
	key := id(item)
	if i := slices.IndexFunc(list, func(x T) bool { return id(x) == key }); i >= 0 {
		list[i] = item
		return list
	}
	return append(list, item)
}

func remove[T any](list []T, key string, id func(T) string) []T {
	return slices.DeleteFunc(list, func(x T) bool { return id(x) == key })
}

func projectID(p Project) string { return p.ID }
func threadID(t Thread) string   { return t.ID }

// Apply folds one stream item into the shell.
func (s *Shell) Apply(raw json.RawMessage) error {
	var item shellItem
	if err := json.Unmarshal(raw, &item); err != nil {
		return err
	}
	switch item.Kind {
	case "snapshot":
		if item.Snapshot == nil {
			return nil
		}
		if len(item.ResolvedRoots) > 0 && string(item.ResolvedRoots) != "null" {
			for _, p := range item.Snapshot.Projects {
				s.Projects = upsert(s.Projects, p, projectID)
			}
			return nil
		}
		s.Projects = item.Snapshot.Projects
		s.Threads = item.Snapshot.Threads
		s.Archived = item.Snapshot.ArchivedThreads
		s.Sequence = item.Snapshot.SnapshotSequence
	case "synchronized":
		s.Synced = true
	default:
		if item.Sequence <= s.Sequence {
			return nil
		}
		s.Sequence = item.Sequence
		switch item.Kind {
		case "project.updated":
			if item.Project != nil {
				s.Projects = upsert(s.Projects, *item.Project, projectID)
			}
		case "project.removed":
			s.Projects = remove(s.Projects, item.ProjectID, projectID)
		case "thread.updated":
			if item.Thread == nil {
				return nil
			}
			if item.Location == "archive" {
				s.Threads = remove(s.Threads, item.Thread.ID, threadID)
				s.Archived = upsert(s.Archived, *item.Thread, threadID)
			} else {
				s.Archived = remove(s.Archived, item.Thread.ID, threadID)
				s.Threads = upsert(s.Threads, *item.Thread, threadID)
			}
		case "thread.removed":
			s.Threads = remove(s.Threads, item.ThreadID, threadID)
			s.Archived = remove(s.Archived, item.ThreadID, threadID)
		}
	}
	return nil
}

func (s *Shell) Project(id string) *Project {
	if i := slices.IndexFunc(s.Projects, func(p Project) bool { return p.ID == id }); i >= 0 {
		return &s.Projects[i]
	}
	return nil
}

func (s *Shell) Thread(id string) *Thread {
	if i := slices.IndexFunc(s.Threads, func(t Thread) bool { return t.ID == id }); i >= 0 {
		return &s.Threads[i]
	}
	if i := slices.IndexFunc(s.Archived, func(t Thread) bool { return t.ID == id }); i >= 0 {
		return &s.Archived[i]
	}
	return nil
}

// ListedThreads returns the listed (top-level, not deleted) threads, newest first.
func (s *Shell) ListedThreads(archived bool) []Thread {
	src := s.Threads
	if archived {
		src = s.Archived
	}
	out := make([]Thread, 0, len(src))
	for _, t := range src {
		if t.Lineage.Listed() && t.DeletedAt == nil {
			out = append(out, t)
		}
	}
	slices.SortStableFunc(out, func(a, b Thread) int { return strings.Compare(b.UpdatedAt, a.UpdatedAt) })
	return out
}

// ThreadView is one thread's transcript, kept current from orchestration.subscribeThread.
// It mirrors the parts of client-runtime's applyOrchestrationV2ProjectionEvent a
// transcript needs.
type ThreadView struct {
	Thread   Thread
	Runs     []Run
	Requests []RuntimeRequest
	Items    []TurnItem
	Sequence int64
	Synced   bool
	// Revision changes whenever anything visible changes, for render caching.
	Revision int
}

type projection struct {
	Thread           Thread           `json:"thread"`
	Runs             []Run            `json:"runs"`
	RuntimeRequests  []RuntimeRequest `json:"runtimeRequests"`
	VisibleTurnItems []turnItemRow    `json:"visibleTurnItems"`
}

type turnItemRow struct {
	Position int             `json:"position"`
	Item     json.RawMessage `json:"item"`
}

type threadItem struct {
	Kind             string      `json:"kind"`
	SnapshotSequence int64       `json:"snapshotSequence"`
	Projection       *projection `json:"projection"`
	Sequence         int64       `json:"sequence"`
	Event            *struct {
		ThreadID string          `json:"threadId"`
		Type     string          `json:"type"`
		Payload  json.RawMessage `json:"payload"`
	} `json:"event"`
}

func runID(r Run) string                { return r.ID }
func requestID(r RuntimeRequest) string { return r.ID }
func itemID(i TurnItem) string          { return i.ID }

// LoadProjection replaces the view with a full projection, as launchThread returns.
func (v *ThreadView) LoadProjection(raw json.RawMessage, sequence int64) error {
	var p projection
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	v.load(&p, sequence)
	return nil
}

func (v *ThreadView) load(p *projection, sequence int64) {
	slices.SortStableFunc(p.VisibleTurnItems, func(a, b turnItemRow) int {
		return a.Position - b.Position
	})
	v.Thread, v.Runs, v.Requests = p.Thread, p.Runs, p.RuntimeRequests
	v.Items = v.Items[:0]
	for _, row := range p.VisibleTurnItems {
		// One item this version cannot read must not keep the thread from opening.
		var it TurnItem
		if json.Unmarshal(row.Item, &it) == nil {
			v.Items = append(v.Items, it)
		}
	}
	v.Sequence = sequence
	v.Revision++
}

// Apply folds one stream item into the view.
func (v *ThreadView) Apply(raw json.RawMessage) error {
	var item threadItem
	if err := json.Unmarshal(raw, &item); err != nil {
		return err
	}
	switch item.Kind {
	case "snapshot":
		if item.Projection != nil {
			v.load(item.Projection, item.SnapshotSequence)
		}
	case "synchronized":
		v.Synced = true
		v.Revision++
	case "event":
		if item.Event == nil || item.Sequence <= v.Sequence {
			return nil
		}
		v.Sequence = item.Sequence
		if item.Event.ThreadID != "" && v.Thread.ID != "" && item.Event.ThreadID != v.Thread.ID {
			return nil
		}
		return v.applyEvent(item.Event.Type, item.Event.Payload)
	}
	return nil
}

func (v *ThreadView) applyEvent(kind string, payload json.RawMessage) error {
	switch {
	case kind == "thread.visit-recorded" || kind == "thread.pull-request-link-updated":
	case strings.HasPrefix(kind, "thread."):
		var t Thread
		if err := json.Unmarshal(payload, &t); err != nil {
			return err
		}
		if t.ID != "" {
			v.Thread = t
		}
	case kind == "run.created" || kind == "run.updated":
		var r Run
		if err := json.Unmarshal(payload, &r); err != nil {
			return err
		}
		v.Runs = upsert(v.Runs, r, runID)
	case kind == "runtime-request.updated":
		var r RuntimeRequest
		if err := json.Unmarshal(payload, &r); err != nil {
			return err
		}
		v.Requests = upsert(v.Requests, r, requestID)
	case kind == "turn-item.updated":
		var it TurnItem
		if err := json.Unmarshal(payload, &it); err != nil {
			return err
		}
		v.Items = upsert(v.Items, it, itemID)
	default:
		return nil
	}
	v.Revision++
	return nil
}

func (v *ThreadView) run(id string) *Run {
	if i := slices.IndexFunc(v.Runs, func(r Run) bool { return r.ID == id }); i >= 0 {
		return &v.Runs[i]
	}
	return nil
}

// Visible returns the items to show: rolled back turns and subagent internals are hidden.
func (v *ThreadView) Visible() []TurnItem {
	out := make([]TurnItem, 0, len(v.Items))
	for _, it := range v.Items {
		if r := v.run(it.RunID); r != nil && r.Status == "rolled_back" {
			continue
		}
		out = append(out, it)
	}
	return out
}

// ActiveRun is the newest run still in progress.
func (v *ThreadView) ActiveRun() *Run {
	for i := len(v.Runs) - 1; i >= 0; i-- {
		if Busy(v.Runs[i].Status) {
			return &v.Runs[i]
		}
	}
	return nil
}

// PendingRequest is the oldest unanswered approval or question, with its turn item.
func (v *ThreadView) PendingRequest() *TurnItem {
	pending := map[string]bool{}
	for _, r := range v.Requests {
		if r.Status == "pending" {
			pending[r.ID] = true
		}
	}
	for i := range v.Items {
		it := &v.Items[i]
		if (it.Type == "approval_request" || it.Type == "user_input_request") && pending[it.RequestID] {
			return it
		}
	}
	return nil
}
