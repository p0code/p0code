package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Tests must not depend on what this machine listens on.
func init() { probePort = func(int) error { return nil } }

type portFixture struct {
	t                                 *testing.T
	s                                 service
	f                                 *fakeDocker
	h                                 http.Handler
	origin, cookie, deploy, other, ai string
	deployID, aiID                    string
}

func newPortFixture(t *testing.T) *portFixture {
	t.Helper()
	s, f := reliabilityService(t)
	p := &portFixture{t: t, s: s, f: f}
	if err := s.store.access(func(st *state) error {
		st.Config.TLS, st.Config.Admin = true, "admin"
		p.origin = st.Config.url("admin")
		_, p.cookie = issue(st, "oauth", true)
		var c credential
		c, p.deploy = issue(st, "p0code", false)
		p.deployID = c.ID
		_, p.other = issue(st, "other", false)
		c, p.ai = issue(st, "agent", false)
		p.aiID = c.ID
		st.Tokens[len(st.Tokens)-1].Hash = mcpHashPrefix + c.Hash
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	p.h = s.handler()
	return p
}

func (p *portFixture) send(method, path, body string, headers map[string]string, cookie string) (int, map[string]any) {
	p.t.Helper()
	r := httptest.NewRequest(method, p.origin+path, strings.NewReader(body))
	for key, value := range headers {
		r.Header.Set(key, value)
	}
	if cookie != "" {
		r.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
	}
	w := httptest.NewRecorder()
	p.h.ServeHTTP(w, r)
	var reply map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &reply)
	return w.Code, reply
}

func (p *portFixture) human(path, body string, want int) map[string]any {
	p.t.Helper()
	code, reply := p.send("POST", path, body, map[string]string{"Origin": p.origin}, p.cookie)
	if code != want {
		p.t.Fatalf("%s %s: %d %v", path, body, code, reply)
	}
	return reply
}

func (p *portFixture) token(body, token, grant string, want int) map[string]any {
	p.t.Helper()
	headers := map[string]string{"Authorization": "Bearer " + token}
	if grant != "" {
		headers[portGrantHeader] = grant
	}
	code, reply := p.send("POST", appPath+"/one/ports", body, headers, "")
	if code != want {
		p.t.Fatalf("%s: %d %v", body, code, reply)
	}
	return reply
}

func (p *portFixture) public(name string) []string {
	p.t.Helper()
	st, err := p.s.store.read()
	if err != nil {
		p.t.Fatal(err)
	}
	return p.f.containers[st.Apps[name].ID].public
}

const mqtt = `{"action":"open","hostPort":1883,"reason":"MQTT devices"}`

func TestPublicPortNeedsHumanReview(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	p.token(mqtt, "p0s_wrong", "", 401)
	p.token(mqtt, p.ai, "", 401)
	p.token(mqtt, p.cookie, "", 401)
	request := p.token(mqtt, p.deploy, "", 202)
	id := request["id"].(string)
	if request["status"] != "pending" || request["containerPort"] != 1883.0 || request["reviewUrl"] != p.origin+"/#/apps/one/ports" {
		t.Fatal(request)
	}
	if again := p.token(mqtt, p.deploy, "", 202); again["id"] != id {
		t.Fatal("duplicate request")
	}
	if len(p.public("one")) != 0 {
		t.Fatal("opened before review")
	}

	decide, approve := "/api/portal/port-requests/"+id, `{"decision":"approve"}`
	for name, attempt := range map[string]struct {
		headers map[string]string
		cookie  string
		want    int
	}{
		"token":            {map[string]string{"Authorization": "Bearer " + p.deploy, "Origin": p.origin}, "", 401},
		"token and cookie": {map[string]string{"Authorization": "Bearer " + p.deploy, "Origin": p.origin}, p.cookie, 401},
		"token as cookie":  {map[string]string{"Origin": p.origin}, p.deploy, 401},
		"session as token": {map[string]string{"Authorization": "Bearer " + p.cookie, "Origin": p.origin}, "", 401},
		"other origin":     {map[string]string{"Origin": "https://one.example.test"}, p.cookie, 403},
		"no origin":        {nil, p.cookie, 403},
	} {
		if code, _ := p.send("POST", decide, approve, attempt.headers, attempt.cookie); code != attempt.want {
			t.Fatalf("%s: %d", name, code)
		}
		if code, _ := p.send("POST", "/api/portal/apps/one/ports", mqtt, attempt.headers, attempt.cookie); code != attempt.want {
			t.Fatalf("direct, %s: %d", name, code)
		}
		if code, _ := p.send("POST", "/api/portal/port-grants", `{"id":"`+p.deployID+`","trusted":true}`, attempt.headers, attempt.cookie); code != attempt.want {
			t.Fatalf("grant, %s: %d", name, code)
		}
	}
	if len(p.public("one")) != 0 {
		t.Fatal("opened without a reviewer")
	}

	if reply := p.human(decide, approve, 200); reply["status"] != "applied" || reply["decidedBy"] != "pair code" {
		t.Fatal(reply)
	}
	if got := p.public("one"); !slices.Equal(got, []string{"0.0.0.0:1883:1883/tcp"}) {
		t.Fatal(got)
	}
	p.human(decide, approve, 400)
	code, status := p.send("GET", appPath+"/one/ports/"+id, "", map[string]string{"Authorization": "Bearer " + p.deploy}, "")
	if code != 200 || status["status"] != "applied" || status["decidedBy"] != "administrator" {
		t.Fatal(code, status)
	}
	if code, _ := p.send("GET", appPath+"/two/ports/"+id, "", map[string]string{"Authorization": "Bearer " + p.deploy}, ""); code != 404 {
		t.Fatal("request read through another app")
	}

	closing := p.token(`{"action":"close","hostPort":1883}`, p.deploy, "", 202)
	p.human("/api/portal/port-requests/"+closing["id"].(string), `{"decision":"deny"}`, 200)
	if len(p.public("one")) != 1 {
		t.Fatal("denied close was applied")
	}
}

func TestPortGrant(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	p.human("/api/portal/port-grants", `{"id":"`+p.aiID+`","trusted":true}`, 400)
	grant := p.human("/api/portal/port-grants", `{"id":"`+p.deployID+`","trusted":true}`, 200)["grant"].(string)

	// Trust needs both secrets of the same token, never a claim.
	p.token(mqtt, p.deploy, "full-access", 403)
	p.token(mqtt, p.deploy, p.deploy, 403)
	p.token(mqtt, p.other, grant, 403)
	p.token(mqtt, grant, grant, 401)
	p.token(`{"action":"open","hostPort":1883,"fullAccess":true}`, p.deploy, "", 400)
	pending := p.token(mqtt, p.deploy, "", 202)

	applied := p.token(mqtt, p.deploy, grant, 200)
	if applied["status"] != "applied" || applied["decidedBy"] != trustedClient || applied["id"] != pending["id"] {
		t.Fatal(applied)
	}
	if len(p.public("one")) != 1 {
		t.Fatal("not opened")
	}
	raw, _ := json.Marshal(p.human("/api/portal/port-grants", `{"id":"`+p.deployID+`","trusted":false}`, 200))
	if strings.Contains(string(raw), "p0sg_") {
		t.Fatal("turning trust off returned a grant")
	}
	p.token(`{"action":"close","hostPort":1883}`, p.deploy, grant, 403)
}

func TestPublicPortValidation(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	p.f.add("elsewhere", "exited", 5000)
	if err := p.s.store.access(func(st *state) error {
		st.Config.CrowdSec = "ip"
		st.Listen = "127.0.0.1:4000"
		two := st.Apps["two"]
		two.PublicPorts = []publicPort{{1884, 1883}}
		two.Previous = &revision{HostPort: 6000}
		st.Apps["two"] = two
		return p.s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	for body, want := range map[string]int{
		`{"action":"open","hostPort":0}`:                          400,
		`{"action":"open","hostPort":443}`:                        400,
		`{"action":"open","hostPort":65536}`:                      400,
		`{"action":"open","hostPort":-1}`:                         400,
		`{"action":"open","hostPort":1883,"containerPort":65536}`: 400,
		`{"action":"open","hostPort":1883,"containerPort":-1}`:    400,
		`{"action":"open","hostPort":"1883:80"}`:                  400,
		`{"action":"toggle","hostPort":1883}`:                     400,
		`{"action":"open","hostPort":1883,"reason":"a\nb"}`:       400,
		`{"action":"open","hostPort":1883,"reason":"a\u202eb"}`:   400,
		`{"action":"open","hostPort":3780}`:                       409,
		`{"action":"open","hostPort":4000}`:                       409,
		`{"action":"open","hostPort":2019}`:                       409,
		`{"action":"open","hostPort":2375}`:                       409,
		`{"action":"open","hostPort":8080}`:                       409,
		`{"action":"open","hostPort":20000}`:                      409,
		`{"action":"open","hostPort":29999}`:                      409,
		`{"action":"open","hostPort":1884}`:                       409,
		`{"action":"open","hostPort":6000}`:                       409,
		`{"action":"close","hostPort":1883}`:                      409,
	} {
		p.token(body, p.deploy, "", want)
	}
	// Only Docker knows about this one, so it surfaces when the request is applied.
	request := p.token(`{"action":"open","hostPort":5000}`, p.deploy, "", 202)
	p.human("/api/portal/port-requests/"+request["id"].(string), `{"decision":"approve"}`, 400)
	_, status := p.send("GET", appPath+"/one/ports/"+request["id"].(string), "", map[string]string{"Authorization": "Bearer " + p.deploy}, "")
	if status["status"] != "failed" || !strings.Contains(status["error"].(string), "another container") {
		t.Fatal(status)
	}

	st, err := p.s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	one := st.Apps["one"]
	one.Current.HostPort = 1884
	if err := st.checkPublicPorts("one", one); !errors.Is(err, errPortConflict) {
		t.Fatal("fixed loopback port took another app's public port", err)
	}
	one = st.Apps["one"]
	one.SignInKey, one.PublicPorts = "key", []publicPort{{1883, 80}}
	if err := st.checkPublicPorts("one", one); !errors.Is(err, errPortConflict) {
		t.Fatal("public port skips sign-in", err)
	}
	one.PublicPorts[0].Container = 1883
	if err := st.checkPublicPorts("one", one); err != nil {
		t.Fatal(err)
	}
}

func TestPublicPortSurvivesReplacements(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	const open = `{"action":"open","hostPort":1883}`
	p.human("/api/portal/apps/one/ports", open, 200)
	want := []string{"0.0.0.0:1883:1883/tcp"}
	// The fake panics when two running containers publish the same port.
	for _, action := range []string{"redeploy", "rollback"} {
		if err := p.s.testAction("one", action); err != nil {
			t.Fatal(action, err)
		}
		if got := p.public("one"); !slices.Equal(got, want) {
			t.Fatal(action, got)
		}
	}
	if err := p.s.store.access(func(st *state) error {
		return p.s.deploy(context.Background(), st, deployInput{Name: "one", Source: source{Kind: "image", Image: "nginx:2"}})
	}); err != nil {
		t.Fatal(err)
	}
	if got := p.public("one"); !slices.Equal(got, want) {
		t.Fatal("deploy", got)
	}

	before, err := p.s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	old := before.Apps["one"].ID
	failStart := func(args []string) error {
		if args[0] == "start" && args[len(args)-1] != old {
			return errors.New("exit status 1")
		}
		return nil
	}
	p.f.fail = failStart
	if err := p.s.testAction("one", "redeploy"); err == nil {
		t.Fatal("broken candidate accepted")
	}
	p.human("/api/portal/apps/one/ports", `{"action":"close","hostPort":1883}`, 400)
	p.f.fail = nil
	after, err := p.s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	if a := after.Apps["one"]; a.ID != old || len(a.PublicPorts) != 1 || p.f.containers[old].status != "running" || !slices.Equal(p.public("one"), want) {
		t.Fatalf("not rolled back: %+v", a)
	}

	p.human("/api/portal/apps/one/ports", `{"action":"close","hostPort":1883}`, 200)
	if err := p.s.testAction("one", "rollback"); err != nil {
		t.Fatal(err)
	}
	for id, c := range p.f.containers {
		if len(c.public) != 0 {
			t.Fatalf("container %s still publishes %v", id, c.public)
		}
	}
}

func TestOpeningAPortRollsBack(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	before, _ := p.s.store.read()
	old := before.Apps["one"].ID
	p.f.fail = func(args []string) error {
		if args[0] == "start" {
			return errors.New("exit status 1")
		}
		return nil
	}
	request := p.token(mqtt, p.deploy, "", 202)
	p.human("/api/portal/port-requests/"+request["id"].(string), `{"decision":"approve"}`, 400)
	st, err := p.s.store.read()
	if err != nil {
		t.Fatal(err)
	}
	if a := st.Apps["one"]; a.ID != old || len(a.PublicPorts) != 0 || p.f.containers[old].status != "running" || len(p.f.containers) != 2 {
		t.Fatalf("%+v %v", a, p.f.containers)
	}
	if st.PortRequests[0].Status != portFailed || st.PortRequests[0].Error == "" {
		t.Fatalf("%+v", st.PortRequests[0])
	}
}

func TestPortRequestLifecycle(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	first := p.token(mqtt, p.deploy, "", 202)["id"].(string)
	if err := p.s.store.access(func(st *state) error {
		st.PortRequests[0].Expires = time.Now().Add(-time.Second)
		return p.s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	p.human("/api/portal/port-requests/"+first, `{"decision":"approve"}`, 400)
	second := p.token(mqtt, p.deploy, "", 202)["id"].(string)
	if second == first {
		t.Fatal("reused an expired request")
	}
	if err := p.s.testAction("one", "remove"); err != nil {
		t.Fatal(err)
	}
	p.human("/api/portal/port-requests/"+second, `{"decision":"approve"}`, 400)

	st := state{Apps: map[string]app{}}
	for i := range maxPending {
		if _, err := st.addPortRequest("one", "t", portInput{Action: "open", Host: 2000 + i, Container: 80}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.addPortRequest("one", "t", portInput{Action: "open", Host: 3000, Container: 80}); err == nil {
		t.Fatal("unbounded pending requests")
	}
}

func TestMcpPortRequestIgnoresGrant(t *testing.T) {
	t.Parallel()
	p := newPortFixture(t)
	grant := p.human("/api/portal/port-grants", `{"id":"`+p.deployID+`","trusted":true}`, 200)["grant"].(string)
	server := httptest.NewServer(p.h)
	defer server.Close()
	for i, token := range []string{p.ai, p.deploy} {
		transport := &mcp.StreamableClientTransport{Endpoint: server.URL + mcpPath, DisableStandaloneSSE: true, HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			r.Header.Set("Authorization", "Bearer "+token)
			r.Header.Set(portGrantHeader, grant)
			return http.DefaultTransport.RoundTrip(r)
		})}}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		session, err := mcp.NewClient(&mcp.Implementation{Name: "t", Version: "1"}, nil).Connect(ctx, transport, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer session.Close()
		call := func(tool string, args map[string]any) string {
			result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: tool, Arguments: args})
			if err != nil || result.IsError {
				t.Fatalf("%s: %v %+v", tool, err, result)
			}
			raw, _ := json.Marshal(result.StructuredContent)
			return string(raw)
		}
		if got := call("request_public_port", map[string]any{"name": "one", "action": "open", "hostPort": 1883 + i}); !strings.Contains(got, `"status":"pending"`) {
			t.Fatal(got)
		}
		if got := call("public_port_status", map[string]any{"name": "one"}); !strings.Contains(got, `"open":[]`) || !strings.Contains(got, fmt.Sprint(1883+i)) {
			t.Fatal(got)
		}
	}
	if len(p.public("one")) != 0 {
		t.Fatal("MCP opened a port")
	}
}

func TestPortsCLIShowsSavedReservationsWithoutPrivateState(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	st := state{
		Apps: map[string]app{
			"web": {
				Current:     revision{Port: 8080, Env: map[string]string{"PASSWORD": "private-env"}},
				Previous:    &revision{HostPort: 8080, Port: 80, Env: map[string]string{"KEY": "private-key"}},
				PublicPorts: []publicPort{{Host: 8883, Container: 1883}},
				SignInKey:   "private-sign-in",
			},
			"api": {Current: revision{HostPort: 9000, Port: 8080}},
		},
		PortRequests: []portRequest{{App: "api", Host: 8080, Status: portPending, Reason: "private-reason"}},
	}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := s.portsCLI(nil, &out); err != nil {
		t.Fatal(err)
	}
	want := "HOST PORT APP SCOPE SOURCE CONTAINER PORT " +
		"8080 web loopback rollback 80 8883 web public app 1883 9000 api loopback current 8080"
	if got := strings.Join(strings.Fields(out.String()), " "); got != want {
		t.Fatalf("unexpected saved ports: %s", got)
	}
	out.Reset()
	if err := s.portsCLI([]string{"--host-port", "8080", "--json"}, &out); err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(out.String()); got != `[{"hostPort":8080,"app":"web","scope":"loopback","source":"rollback","containerPort":80}]` {
		t.Fatalf("unexpected host port lookup: %s", got)
	}
}
