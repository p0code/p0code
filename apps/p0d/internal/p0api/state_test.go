package p0api

import (
	"encoding/json"
	"testing"
)

func TestShellApply(t *testing.T) {
	var s Shell
	steps := []string{
		`{"kind":"snapshot","snapshot":{"snapshotSequence":10,
			"projects":[{"id":"p1","title":"One","workspaceRoot":"/w/one"}],
			"threads":[{"id":"t1","projectId":"p1","title":"Old","updatedAt":"2026-01-01T00:00:00.000Z","lineage":{}},
			           {"id":"sub","projectId":"p1","title":"Sub","lineage":{"relationshipToParent":"subagent"}}],
			"archivedThreads":[]}}`,
		`{"kind":"thread.updated","sequence":9,"location":"active","thread":{"id":"stale","projectId":"p1"}}`,
		`{"kind":"thread.updated","sequence":11,"location":"active","thread":{"id":"t2","projectId":"p1","title":"New","updatedAt":"2026-02-01T00:00:00.000Z","lineage":{}}}`,
		`{"kind":"thread.updated","sequence":12,"location":"archive","thread":{"id":"t1","projectId":"p1","title":"Old","lineage":{}}}`,
		`{"kind":"project.updated","sequence":13,"project":{"id":"p2","title":"Two","workspaceRoot":"/w/two"}}`,
		`{"kind":"synchronized"}`,
	}
	for _, step := range steps {
		if err := s.Apply(json.RawMessage(step)); err != nil {
			t.Fatal(err)
		}
	}
	if !s.Synced || s.Sequence != 13 {
		t.Fatalf("synced=%v seq=%d", s.Synced, s.Sequence)
	}
	listed := s.ListedThreads(false)
	if len(listed) != 1 || listed[0].ID != "t2" {
		t.Fatalf("listed: %+v", listed)
	}
	if archived := s.ListedThreads(true); len(archived) != 1 || archived[0].ID != "t1" {
		t.Fatalf("archived: %+v", archived)
	}
	if s.Thread("stale") != nil {
		t.Fatal("applied an event older than the snapshot")
	}
	if len(s.Projects) != 2 {
		t.Fatalf("projects: %d", len(s.Projects))
	}

	// Un-archiving moves it back.
	s.Apply(json.RawMessage(`{"kind":"thread.updated","sequence":14,"location":"active","thread":{"id":"t1","projectId":"p1","lineage":{}}}`))
	if len(s.Archived) != 0 || len(s.Threads) != 3 {
		t.Fatalf("unarchive: active=%d archived=%d", len(s.Threads), len(s.Archived))
	}
}

func TestThreadViewApply(t *testing.T) {
	var v ThreadView
	steps := []string{
		`{"kind":"snapshot","snapshotSequence":5,"projection":{
			"thread":{"id":"t1","title":"Hi","status":"running"},
			"runs":[{"id":"r1","ordinal":1,"status":"running"},{"id":"r0","ordinal":0,"status":"rolled_back"}],
			"runtimeRequests":[],
			"visibleTurnItems":[
				{"position":2,"item":{"id":"a1","type":"assistant_message","runId":"r1","text":"Hel","streaming":true}},
				{"position":1,"item":{"id":"u1","type":"user_message","runId":"r1","text":"hello"}},
				{"position":0,"item":{"id":"gone","type":"user_message","runId":"r0","text":"undone"}}]}}`,
		`{"kind":"event","sequence":6,"event":{"threadId":"t1","type":"turn-item.updated","payload":{"id":"a1","type":"assistant_message","runId":"r1","text":"Hello there","streaming":false,"status":"completed"}}}`,
		`{"kind":"event","sequence":7,"event":{"threadId":"t1","type":"turn-item.updated","payload":{"id":"q1","type":"approval_request","runId":"r1","requestId":"req1","requestKind":"command","prompt":"rm -rf build"}}}`,
		`{"kind":"event","sequence":8,"event":{"threadId":"t1","type":"runtime-request.updated","payload":{"id":"req1","kind":"command","status":"pending"}}}`,
		`{"kind":"event","sequence":9,"event":{"threadId":"t1","type":"thread.metadata-updated","payload":{"id":"t1","title":"Renamed","status":"waiting"}}}`,
		`{"kind":"event","sequence":10,"event":{"threadId":"t1","type":"something.new","payload":{}}}`,
	}
	for _, step := range steps {
		if err := v.Apply(json.RawMessage(step)); err != nil {
			t.Fatal(err)
		}
	}
	visible := v.Visible()
	if len(visible) != 3 || visible[0].ID != "u1" || visible[1].Text != "Hello there" {
		t.Fatalf("visible: %+v", visible)
	}
	if v.Thread.Title != "Renamed" || v.Sequence != 10 {
		t.Fatalf("thread=%q seq=%d", v.Thread.Title, v.Sequence)
	}
	if req := v.PendingRequest(); req == nil || req.RequestID != "req1" {
		t.Fatalf("pending: %+v", req)
	}
	if r := v.ActiveRun(); r == nil || r.ID != "r1" {
		t.Fatalf("active run: %+v", r)
	}
	v.Apply(json.RawMessage(`{"kind":"event","sequence":11,"event":{"threadId":"t1","type":"runtime-request.updated","payload":{"id":"req1","status":"resolved"}}}`))
	v.Apply(json.RawMessage(`{"kind":"event","sequence":12,"event":{"threadId":"t1","type":"run.updated","payload":{"id":"r1","ordinal":1,"status":"completed"}}}`))
	if v.PendingRequest() != nil || v.ActiveRun() != nil {
		t.Fatal("request and run should be settled")
	}
}

func TestConfigDefaults(t *testing.T) {
	var c Config
	err := ApplyConfig(&c, json.RawMessage(`{"version":1,"type":"snapshot","config":{
		"providers":[
			{"instanceId":"off","enabled":false,"installed":true,"status":"ready","models":[{"slug":"x","name":"X"}]},
			{"instanceId":"claudeAgent","displayName":"Claude","enabled":true,"installed":true,"status":"ready",
			 "models":[{"slug":"sonnet","name":"Sonnet"},{"slug":"opus","name":"Opus","isDefault":true}]}],
		"settings":{"defaultModelSelection":{"provider":"off","model":"x"}}}}`))
	if err != nil {
		t.Fatal(err)
	}
	sel := c.DefaultSelection(nil)
	if sel == nil || sel.InstanceID != "claudeAgent" || sel.Model != "opus" {
		t.Fatalf("default: %+v", sel)
	}
	if got := c.ModelLabel(sel); got != "Claude · Opus" {
		t.Fatalf("label %q", got)
	}
	project := &Project{DefaultModelSelection: &ModelSelection{InstanceID: "claudeAgent", Model: "sonnet"}}
	if sel := c.DefaultSelection(project); sel.Model != "sonnet" {
		t.Fatalf("project default ignored: %+v", sel)
	}
	ApplyConfig(&c, json.RawMessage(`{"version":1,"type":"providerStatuses","payload":{"providers":[]}}`))
	if c.DefaultSelection(nil) != nil {
		t.Fatal("expected no usable provider")
	}
}
