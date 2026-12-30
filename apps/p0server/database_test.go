package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

const externalURL = "postgresql://neon:sentinel%2Fpass@ep-one.neon.tech/main?sslmode=require"

// databaseFixture adds database containers and networks to fakeDocker, and records what each
// container received.
type databaseFixture struct {
	*testing.T
	s               service
	f               *fakeDocker
	h               http.Handler
	admin           string
	session, bearer string
	args            []string            // every docker argument
	env             map[string]string   // env file by container ID or database host
	networks        map[string][]string // by app container ID
	created         map[string][]string // database create arguments by host
	state           map[string]string   // database container state by host
	setup           []string            // SQL sent on stdin
	setupErr        error
}

func newDatabaseFixture(t *testing.T) *databaseFixture {
	s, f := reliabilityService(t)
	d := &databaseFixture{T: t, f: f, env: map[string]string{}, networks: map[string][]string{}, created: map[string][]string{}, state: map[string]string{}}
	known := map[string]bool{}
	s.docker.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
		d.args = append(d.args, args...)
		last := args[len(args)-1]
		env := ""
		if i := slices.Index(args, "--env-file"); i >= 0 {
			data, err := os.ReadFile(args[i+1])
			if err != nil {
				t.Fatal(err)
			}
			env = string(data)
		}
		missing := func() ([]byte, error) {
			return []byte("Error: No such container: " + last), errors.New("exit status 1")
		}
		labels := func() string {
			return fmt.Sprintf(`{"dev.p0code.database.owner":%q,"dev.p0code.database.name":%q}`, deploymentOwner(s.store.dir), last[len("p0db-12345678-"):])
		}
		switch {
		case args[0] == "network" && args[1] == "inspect":
			if !known[last] {
				return []byte("network not found"), errors.New("exit status 1")
			}
			return fmt.Appendf(nil, `[{"Internal":true,"Labels":%s}]`, labels()), nil
		case args[0] == "network" && args[1] == "create":
			if !slices.Contains(args, "--internal") {
				t.Error("network is not internal")
			}
			known[last] = true
			return nil, nil
		case args[0] == "network" && args[1] == "connect":
			if f.containers[last].status != "created" {
				t.Error("app joined the network after it started")
			}
			d.networks[last] = append(d.networks[last], args[len(args)-2])
			return nil, nil
		case args[0] == "create" && strings.HasPrefix(args[2], "p0db-"):
			d.created[args[2]], d.env[args[2]], d.state[args[2]] = slices.Clone(args), env, "created"
			return []byte(strings.Repeat("d", 64)), nil
		case strings.HasPrefix(last, "p0db-"):
			if d.state[last] == "" {
				return missing()
			}
			switch args[0] {
			case "start":
				d.state[last] = "running"
			case "stop":
				d.state[last] = "exited"
			case "rm":
				t.Error("removed a database container")
			}
			return fmt.Appendf(nil, `[{"Id":%q,"State":{"Status":%q,"Health":{"Status":"healthy"}},"Config":{"Labels":%s}}]`, strings.Repeat("d", 64), d.state[last], labels()), nil
		}
		if args[0] == "volume" {
			t.Errorf("touched volumes: %q", args)
		}
		out, err := f.run(ctx, bin, args...)
		if args[0] == "create" && err == nil {
			d.env[string(out)] = env
		}
		if args[0] == "logs" {
			out = []byte("connecting to " + d.env[last])
		}
		return out, err
	}
	s.docker.build = func(_ context.Context, in io.Reader, bin string, args ...string) ([]byte, error) {
		d.args = append(d.args, args...)
		sql, _ := io.ReadAll(in)
		d.setup = append(d.setup, string(sql))
		if strings.Contains(string(sql), "performance_schema.processlist") {
			return []byte("3\n19\n"), d.setupErr
		}
		return nil, d.setupErr
	}
	if err := s.store.access(func(st *state) error {
		st.Config = config{BaseDomain: "example.test", TLS: true, Admin: "admin"}
		_, d.session = issue(st, "admin", true)
		_, d.bearer = issue(st, "agent", false)
		return s.store.save(st)
	}); err != nil {
		t.Fatal(err)
	}
	// The shared fixture's fake Caddy serves each name once, without the HTTPS redirect's second route.
	adapt := s.run
	s.run = func(ctx context.Context, bin string, args ...string) ([]byte, error) {
		if args[0] != "adapt" {
			return adapt(ctx, bin, args...)
		}
		data, err := os.ReadFile(s.store.dir + "/routes")
		var routes []string
		for line := range strings.Lines(string(data)) {
			if host, ok := strings.CutSuffix(strings.TrimPrefix(strings.TrimSpace(line), "http://"), ".example.test {"); ok {
				routes = append(routes, fmt.Sprintf(`{"match":[{"host":["%s.example.test"]}]}`, host))
			}
		}
		return fmt.Appendf(nil, `{"apps":{"http":{"servers":{"a":{"routes":[%s]}}}}}`, strings.Join(routes, ",")), err
	}
	d.s, d.h, d.admin = s, s.handler(), "https://admin.example.test"
	return d
}

func (d *databaseFixture) call(want int, method, path, body string, agent bool) string {
	d.Helper()
	r := httptest.NewRequest(method, d.admin+path, strings.NewReader(body))
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("Content-Type", "application/json")
	if agent {
		r.Header.Set("Authorization", "Bearer "+d.bearer)
	} else {
		r.Header.Set("Origin", d.admin)
		r.AddCookie(&http.Cookie{Name: cookieName, Value: d.session})
	}
	w := httptest.NewRecorder()
	d.h.ServeHTTP(w, r)
	if w.Code != want {
		d.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, want, w.Body)
	}
	return w.Body.String()
}

func (d *databaseFixture) tool(name, arguments string) string {
	d.Helper()
	return d.call(200, "POST", mcpPath, fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":%q,"arguments":%s}}`, name, arguments), true)
}

func (d *databaseFixture) appEnv(app string) string { return d.env[d.s.testApp(d.T, app).ID] }

func (d *databaseFixture) secrets() []string {
	st, err := d.s.store.read()
	if err != nil {
		d.Fatal(err)
	}
	all := []string{externalURL, "sentinel"}
	for _, db := range st.Databases {
		if db.Password != "" {
			all = append(all, db.Password)
		}
		for _, grant := range db.Grants {
			if grant.Password != "" {
				all = append(all, grant.Password)
			}
		}
	}
	return all
}

func (d *databaseFixture) clean(where, text string) {
	d.Helper()
	for _, value := range d.secrets() {
		if strings.Contains(text, value) {
			d.Fatalf("%s holds a credential: %s", where, text)
		}
	}
}

func TestDatabasesCLISavedAccess(t *testing.T) {
	s := service{store: store{dir: t.TempDir()}}
	st := state{
		Apps: map[string]app{
			"shop": {Database: "main", Current: revision{Env: map[string]string{"TOKEN": "sentinel-env"}}},
		},
		Databases: map[string]database{
			"main": {Engine: "mysql", Password: "sentinel-root", Grants: map[string]databaseGrant{
				"shop": {Password: "sentinel-shop"}, "worker": {Password: "sentinel-worker"},
			}},
			"archive": {Engine: "postgres", URL: externalURL, Grants: map[string]databaseGrant{"shop": {}}},
		},
	}
	if err := s.store.save(&st); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) string {
		t.Helper()
		var out strings.Builder
		if err := s.databasesCLI(args, &out); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.String(), "sentinel") || strings.Contains(out.String(), "neon.tech") {
			t.Fatal("database listing disclosed private connection or app details")
		}
		return out.String()
	}
	run()
	check := func(want []databaseAccess, args ...string) {
		t.Helper()
		var rows []databaseAccess
		if err := json.Unmarshal([]byte(run(append(args, "--json")...)), &rows); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(rows, want) {
			t.Fatalf("databases %v: got %+v, want %+v", args, rows, want)
		}
	}
	check([]databaseAccess{
		{Name: "archive", Engine: "postgres", Kind: "external", LinkedApps: []string{}, ApprovedOnly: []string{"shop"}},
		{Name: "main", Engine: "mysql", Kind: "managed", LinkedApps: []string{"shop"}, ApprovedOnly: []string{"worker"}},
	})
	// An approval can precede the app's first deployment or outlast its removal.
	check([]databaseAccess{
		{Name: "main", Engine: "mysql", Kind: "managed", LinkedApps: []string{}, ApprovedOnly: []string{"worker"}},
	}, "--app", "worker")
}

func TestManagedDatabase(t *testing.T) {
	for _, engine := range []string{"postgres", "mysql"} {
		t.Run(engine, func(t *testing.T) {
			d := newDatabaseFixture(t)
			var responses []string
			ok := func(method, path, body string, agent bool) {
				t.Helper()
				responses = append(responses, d.call(200, method, path, body, agent))
			}
			ok("POST", "/api/portal/databases", `{"name":"main","engine":"`+engine+`"}`, false)
			host := databaseHost(d.s.store.dir, "main")
			create := d.created[host]
			if slices.ContainsFunc(create, func(arg string) bool {
				return strings.HasPrefix(arg, "--publish") || strings.HasPrefix(arg, "-p") || strings.HasPrefix(arg, labelPrefix)
			}) || create[slices.Index(create, "--network")+1] != host || !strings.Contains(strings.Join(create, " "), "source="+databaseVolume(d.s.store.dir, "main")+",") {
				t.Fatalf("create: %q", create)
			}

			// Without a grant neither an agent nor the panel may link.
			link := `{"action":"link-database","database":"main"}`
			d.call(400, "POST", appPath+"/one/actions", link, true)
			d.call(400, "POST", "/api/portal/apps/one/database", `{"database":"main"}`, false)
			if out := d.tool("link_database", `{"name":"one","database":"main"}`); !strings.Contains(out, `"isError":true`) {
				t.Fatal(out)
			}
			ok("POST", "/api/portal/databases/main/grants", `{"app":"one","approved":true}`, false)
			ok("POST", "/api/portal/databases/main/grants", `{"app":"two","approved":true}`, false)
			ok("POST", appPath+"/one/actions", link, true)
			responses = append(responses, d.tool("link_database", `{"name":"two","database":"main"}`))

			st, _ := d.s.store.read()
			one, two := st.databaseLink(d.s.store.dir, "one", "main").url, st.databaseLink(d.s.store.dir, "two", "main").url
			if one == two || d.appEnv("one") != "DATABASE_URL="+one+"\n" || d.appEnv("two") != "DATABASE_URL="+two+"\n" {
				t.Fatal("apps did not receive their own URL")
			}
			if len(d.setup) != 2 || strings.Contains(d.setup[0], databaseUser("two")) {
				t.Fatalf("setup ran %d times", len(d.setup))
			}

			// Every kind of replacement keeps the link, the network and the empty app environment.
			for _, step := range []struct{ path, body string }{
				{appPath + "/one/actions", `{"action":"redeploy"}`},
				{appPath, `{"name":"one","source":{"_tag":"image","image":"nginx:2"}}`},
				{appPath + "/one/actions", `{"action":"rollback"}`},
			} {
				old := d.s.testApp(t, "one").ID
				ok("POST", step.path, step.body, true)
				a := d.s.testApp(t, "one")
				if a.ID == old || a.Database != "main" || d.env[a.ID] != "DATABASE_URL="+one+"\n" || !slices.Equal(d.networks[a.ID], []string{host}) || a.Current.Env[databaseVariable] != "" {
					t.Fatalf("%s lost the database: %+v", step.body, a)
				}
			}
			ok("GET", "/api/portal/apps/one", "", false)
			ok("GET", "/api/portal/databases", "", false)
			ok("GET", databasePath, "", true)
			ok("GET", appPath+"/one", "", true)
			ok("GET", appPath+"/one/logs", "", true)
			responses = append(responses, d.tool("list_databases", `{}`), d.tool("app_logs", `{"name":"one"}`))
			d.clean("a response", strings.Join(responses, "\n"))
			d.clean("a Docker argument", strings.Join(d.args, "\n"))
			history, _ := json.Marshal(d.s.testApp(t, "one").History)
			d.clean("history", string(history))

			// Revoking is refused while linked. Later approval issues another password.
			revoke := `{"app":"one","approved":false}`
			d.call(400, "POST", "/api/portal/databases/main/grants", revoke, false)
			ok("POST", appPath+"/one/actions", `{"action":"link-database","database":""}`, true)
			if a := d.s.testApp(t, "one"); d.env[a.ID] != "" || len(d.networks[a.ID]) != 0 {
				t.Fatal("unlinked app kept access")
			}
			// Don't report success or discard the grant if the engine still accepts the old login.
			d.setupErr = errors.New("exec failed")
			d.call(400, "POST", "/api/portal/databases/main/grants", revoke, false)
			st, _ = d.s.store.read()
			if st.mayLink("one", "main", nil) != nil {
				t.Fatal("failed revocation lost the approval needed to retry")
			}
			d.setupErr = nil
			start := len(d.setup)
			ok("POST", "/api/portal/databases/main/grants", revoke, false)
			revocation := strings.Join(d.setup[start:], "\n")
			lock, terminate := "NOLOGIN", "pg_terminate_backend"
			if engine == "mysql" {
				lock, terminate = "ACCOUNT LOCK", "KILL CONNECTION 3;\nKILL CONNECTION 19;"
			}
			if !strings.Contains(revocation, databaseUser("one")) || !strings.Contains(revocation, lock) || !strings.Contains(revocation, terminate) {
				t.Fatalf("did not revoke app login and sessions: %s", revocation)
			}
			ok("POST", "/api/portal/databases/main/grants", `{"app":"one","approved":true}`, false)
			st, _ = d.s.store.read()
			if st.databaseLink(d.s.store.dir, "one", "main").url == one {
				t.Fatal("password survived a revoked approval")
			}

			// A container deleted outside p0server comes back with the same volume and password.
			delete(d.state, host)
			before := d.env[host]
			ok("POST", "/api/portal/databases/main/actions", `{"action":"start"}`, false)
			if !slices.Equal(slices.DeleteFunc(slices.Clone(d.created[host]), func(a string) bool { return strings.Contains(a, ".env-") }), slices.DeleteFunc(slices.Clone(create), func(a string) bool { return strings.Contains(a, ".env-") })) || d.env[host] != before {
				t.Fatal("database came back with other settings")
			}
			ok("POST", "/api/portal/databases/main/actions", `{"action":"stop"}`, false)
			d.call(400, "POST", appPath+"/one/actions", link, true) // stopped
			d.call(400, "POST", "/api/portal/databases/main/actions", `{"action":"forget"}`, false)
		})
	}
}

func TestExternalDatabase(t *testing.T) {
	d := newDatabaseFixture(t)
	add := `{"name":"neon","url":"` + externalURL + `"}`
	d.call(401, "POST", "/api/portal/databases", add, true)
	d.admin = "https://evil.example.test"
	d.call(401, "POST", "/api/portal/databases", add, false)
	d.admin = "https://admin.example.test"
	for _, bad := range []string{"http://user:sentinel@host/db", "postgres://user:sentinel@/db", "postgres://user:sentinel@host:bad/db", `postgres://user:sentinel@host/db\nPATH=/x`} {
		d.clean("a refusal", d.call(400, "POST", "/api/portal/databases", `{"name":"bad","url":"`+bad+`"}`, false))
	}
	d.clean("the new entry", d.call(200, "POST", "/api/portal/databases", add, false))
	d.call(200, "POST", "/api/portal/databases/neon/grants", `{"app":"new","approved":true}`, false)

	// Approval before the first deploy lets an app start with its database.
	d.call(200, "POST", appPath, `{"name":"new","source":{"_tag":"image","image":"nginx"},"database":"neon"}`, true)
	a := d.s.testApp(t, "new")
	if d.env[a.ID] != "DATABASE_URL="+externalURL+"\n" || len(d.networks[a.ID]) != 0 || len(d.setup) != 0 {
		t.Fatalf("external link: %q %v", d.env[a.ID], d.networks[a.ID])
	}
	d.clean("a log", d.call(200, "GET", appPath+"/new/logs", "", true))
	d.clean("a Docker argument", strings.Join(d.args, "\n"))

	rotated := strings.Replace(externalURL, "sentinel", "sentinel-next", 1)
	d.clean("the rotated entry", d.call(200, "POST", "/api/portal/databases/neon/url", `{"url":"`+rotated+`"}`, false))
	d.call(400, "POST", "/api/portal/databases/neon/url", `{"url":"mysql://u:p@host/db"}`, false)
	d.call(200, "POST", appPath+"/new/actions", `{"action":"redeploy"}`, true)
	if d.appEnv("new") != "DATABASE_URL="+rotated+"\n" {
		t.Fatal("redeploy kept the old URL")
	}
	d.call(400, "POST", "/api/portal/databases/neon/actions", `{"action":"forget"}`, false)
	d.call(200, "POST", "/api/portal/apps/new/database", `{"database":""}`, false)
	d.call(200, "POST", "/api/portal/databases/neon/grants", `{"app":"new","approved":false}`, false)
	d.call(200, "POST", "/api/portal/databases/neon/actions", `{"action":"forget"}`, false)
}

func TestDatabaseNeverReplacesAppVariable(t *testing.T) {
	d := newDatabaseFixture(t)
	d.call(200, "POST", "/api/portal/databases", `{"name":"neon","url":"`+externalURL+`"}`, false)
	d.call(200, "POST", "/api/portal/databases/neon/grants", `{"app":"one","approved":true}`, false)
	own := `{"env":{"DATABASE_URL":"mysql://own"}}`
	d.call(200, "POST", "/api/portal/apps/one/env", own, false)
	d.call(400, "POST", appPath+"/one/actions", `{"action":"link-database","database":"neon"}`, true)
	d.call(200, "POST", "/api/portal/apps/one/env", `{"env":{}}`, false)
	d.call(200, "POST", appPath+"/one/actions", `{"action":"link-database","database":"neon"}`, true)
	id := d.s.testApp(t, "one").ID
	d.call(400, "POST", "/api/portal/apps/one/env", own, false)
	d.call(400, "POST", appPath+"/one/actions", `{"action":"rollback"}`, true) // its variables include DATABASE_URL
	d.call(400, "POST", appPath, `{"name":"one","source":{"_tag":"image","image":"nginx"},"env":{"DATABASE_URL":"x"}}`, true)
	for _, name := range []string{"missing", "neon"} { // unknown, and not approved for this app
		d.call(400, "POST", buildPath+"?name=fresh&database="+name, "", true)
	}
	if a := d.s.testApp(t, "one"); a.ID != id || d.f.containers[id].status != "running" {
		t.Fatal("a refused change touched the app")
	}
}

func TestFailedDatabaseSetupKeepsApp(t *testing.T) {
	d := newDatabaseFixture(t)
	d.call(200, "POST", "/api/portal/databases", `{"name":"main","engine":"postgres"}`, false)
	d.call(200, "POST", "/api/portal/databases/main/grants", `{"app":"one","approved":true}`, false)
	d.setupErr = errors.New("exit status 3")
	id := d.s.testApp(t, "one").ID
	d.clean("the failure", d.call(400, "POST", appPath+"/one/actions", `{"action":"link-database","database":"main"}`, true))
	if a := d.s.testApp(t, "one"); a.ID != id || a.Database != "" || d.f.containers[id].status != "running" {
		t.Fatalf("app changed: %+v", a)
	}
}

func TestDatabaseGrantWaitsForDeployment(t *testing.T) {
	d := newDatabaseFixture(t)
	d.call(200, "POST", "/api/portal/databases", `{"name":"neon","url":"`+externalURL+`"}`, false)
	d.call(200, "POST", "/api/portal/databases/neon/grants", `{"app":"one","approved":true}`, false)
	d.f.fail = func(args []string) error {
		if args[0] == "create" {
			// The state lock is free here, and the link is not saved yet.
			d.f.mu.Unlock()
			defer d.f.mu.Lock()
			d.call(400, "POST", "/api/portal/databases/neon/grants", `{"app":"one","approved":false}`, false)
		}
		return nil
	}
	d.call(200, "POST", appPath+"/one/actions", `{"action":"link-database","database":"neon"}`, true)
}

func TestMySQLGrantCoversOneApp(t *testing.T) {
	if sql := databaseSetup("mysql", "a-b", "secret"); !strings.Contains(sql, "ON `app\\_a\\_b`.* TO") {
		t.Fatalf("wildcard grant: %s", sql)
	}
	if user := databaseUser(strings.Repeat("a", 48)); len(user) > 32 {
		t.Fatalf("user name too long for MySQL: %s", user)
	}
}
