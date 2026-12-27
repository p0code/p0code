package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	databaseVariable = "DATABASE_URL"
	databasePath     = "/api/deploy/docker/databases"
	// Not labelPrefix: startup recovery removes unknown containers that carry the deploy labels.
	databaseLabel = "dev.p0code.database."
)

// A managed database is a container p0server runs. An external one is only a URL.
type database struct {
	Engine string
	URL    string `json:",omitempty"` // external databases only
	Image  string `json:",omitempty"`
	// Superuser password, read by the image when it initializes an empty volume.
	Password string                   `json:",omitempty"`
	Grants   map[string]databaseGrant `json:",omitempty"` // by app name, given in the panel
}

// The app's own login on a managed database. External databases have only their URL.
type databaseGrant struct {
	Password string `json:",omitempty"`
}

// What a new container of a linked app needs.
type databaseLink struct{ url, network string }

type databaseEngine struct {
	image, dataPath, passwordVariable, health string
	env, exec                                 []string
}

// Health checks use TCP, because the servers that initialize a volume listen only on a socket.
// Setup SQL goes in on stdin, and the images already hold what the client needs to sign in.
var databaseEngines = map[string]databaseEngine{
	"postgres": {
		image: "postgres:17", dataPath: "/var/lib/postgresql/data", passwordVariable: "POSTGRES_PASSWORD",
		health: "pg_isready --host 127.0.0.1 --username postgres",
		exec:   []string{"psql", "--no-psqlrc", "--quiet", "--set", "ON_ERROR_STOP=1", "--username", "postgres", "--dbname", "postgres"},
	},
	"mysql": {
		image: "mysql:8.4", dataPath: "/var/lib/mysql", passwordVariable: "MYSQL_ROOT_PASSWORD",
		health: "mysqladmin ping --host 127.0.0.1 --silent",
		env:    []string{"MYSQL_ROOT_HOST=localhost"},
		exec:   []string{"sh", "-c", `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --batch --skip-column-names --user=root --host=localhost`},
	},
}

var errNoDatabase = errors.New("database not found")

func (d database) external() bool { return d.URL != "" }

// Names the container and its private network, and is the host name apps connect to.
func databaseHost(dir, name string) string {
	return "p0db-" + deploymentOwner(dir)[:8] + "-" + name
}

func databaseVolume(dir, name string) string {
	return "p0code-db-" + name + "-" + digest(deploymentOwner(dir) + "\n" + name)[:12]
}

// App names cannot contain underscores, so two apps never share a schema.
func databaseSchema(app string) string { return "app_" + strings.ReplaceAll(app, "-", "_") }

// MySQL allows 32 characters, fewer than an app name.
func databaseUser(app string) string { return "app_" + digest(app)[:16] }

// Never returns a parse error, because it would quote the credentials.
func parseDatabaseURL(raw string) (engine string, err error) {
	invalid := errors.New("Enter a full connection URL starting with postgres://, postgresql:// or mysql://.")
	if len(raw) > 4096 || strings.IndexFunc(raw, func(r rune) bool { return r <= ' ' || r == 0x7f }) >= 0 {
		return "", invalid
	}
	u, parseErr := url.Parse(raw)
	if parseErr != nil || u.Hostname() == "" {
		return "", invalid
	}
	switch u.Scheme {
	case "postgres", "postgresql":
		return "postgres", nil
	case "mysql":
		return "mysql", nil
	}
	return "", invalid
}

func (st *state) mayLink(app, name string, env map[string]string) error {
	if name == "" {
		return nil
	}
	db, ok := st.Databases[name]
	if !ok {
		return errNoDatabase
	}
	if _, ok := db.Grants[app]; !ok {
		return fmt.Errorf("%s is not approved to use database %s. An administrator must approve it in the p0server panel first.", app, name)
	}
	if _, ok := env[databaseVariable]; ok {
		return fmt.Errorf("%s sets its own %s. Remove that variable, or unlink the database, so that neither replaces the other.", app, databaseVariable)
	}
	return nil
}

func (st *state) databaseLink(dir, app, name string) databaseLink {
	db, ok := st.Databases[name]
	if !ok {
		return databaseLink{}
	}
	if db.external() {
		return databaseLink{url: db.URL}
	}
	host := databaseHost(dir, name)
	u := url.URL{Scheme: "mysql", User: url.UserPassword(databaseUser(app), db.Grants[app].Password), Host: host + ":3306", Path: "/" + databaseSchema(app)}
	if db.Engine == "postgres" {
		// The connection stays on this server's private network, where Postgres offers no TLS.
		u.Scheme, u.Host, u.RawQuery = "postgresql", host+":5432", "sslmode=disable"
	}
	return databaseLink{url: u.String(), network: host}
}

// Apps may print their connection URL. Removes current credentials from text that leaves the server.
func (st *state) redact(text string) string {
	var urls, passwords []string
	for _, db := range st.Databases {
		for _, grant := range db.Grants {
			passwords = append(passwords, grant.Password)
		}
		passwords = append(passwords, db.Password)
		if !db.external() {
			continue
		}
		urls = append(urls, db.URL)
		if u, err := url.Parse(db.URL); err == nil {
			decoded, _ := u.User.Password()
			passwords = append(passwords, decoded, url.QueryEscape(decoded), url.PathEscape(decoded), u.Query().Get("password"))
		}
	}
	for _, value := range urls {
		text = strings.ReplaceAll(text, value, "[redacted]")
	}
	for _, value := range passwords {
		// A very short password would blank out ordinary words.
		if len(value) >= 6 {
			text = strings.ReplaceAll(text, value, "[redacted]")
		}
	}
	return text
}

func (st *state) redactLogs(view logView, err error) (logView, error) {
	for i, line := range view.Lines {
		view.Lines[i] = st.redact(line)
	}
	return view, err
}

func (d docker) inspectDatabase(ctx context.Context, dir, name string) (container, error) {
	out, err := d.call(ctx, "container", "inspect", "--", databaseHost(dir, name))
	if err != nil {
		return container{}, err
	}
	var all []container
	if json.Unmarshal(out, &all) != nil || len(all) != 1 {
		return container{}, errors.New("invalid Docker inspect response")
	}
	if labels := all[0].Config.Labels; labels[databaseLabel+"owner"] != deploymentOwner(dir) || labels[databaseLabel+"name"] != name {
		return container{}, errors.New("container ownership mismatch")
	}
	return all[0], nil
}

func databaseState(c container, err error) string {
	switch {
	case errors.Is(err, errNoContainer):
		return "missing"
	case err != nil:
		return "unknown"
	case c.State.Status == "restarting":
		return "unhealthy"
	case c.State.Status != "running":
		return "stopped"
	case c.State.Health != nil && c.State.Health.Status != "healthy":
		return c.State.Health.Status
	}
	return "running"
}

// An internal network has no route to or from the outside.
func (d docker) ensureDatabaseNetwork(ctx context.Context, dir, name string) error {
	host := databaseHost(dir, name)
	out, err := d.call(ctx, "network", "inspect", "--", host)
	if err != nil {
		if _, err = d.call(ctx, "network", "create", "--internal", "--label", databaseLabel+"owner="+deploymentOwner(dir), "--label", databaseLabel+"name="+name, "--", host); err != nil {
			return fmt.Errorf("prepare the database's private network: %w", err)
		}
		return nil
	}
	var all []struct {
		Internal bool
		Labels   map[string]string
	}
	if json.Unmarshal(out, &all) != nil || len(all) != 1 || !all[0].Internal || all[0].Labels[databaseLabel+"owner"] != deploymentOwner(dir) {
		return fmt.Errorf("Docker network %s is not the private network p0server created", host)
	}
	return nil
}

func (d docker) createDatabase(ctx context.Context, dir, name string, db database) error {
	engine := databaseEngines[db.Engine]
	host, owner := databaseHost(dir, name), deploymentOwner(dir)
	if _, err := d.call(ctx, "pull", "--quiet", "--", db.Image); err != nil {
		return err
	}
	env, err := writeEnvFile(dir, append([]string{engine.passwordVariable + "=" + db.Password}, engine.env...))
	if err != nil {
		return err
	}
	defer os.Remove(env)
	_, err = d.call(ctx, "create", "--name", host, "--network", host, "--restart", "unless-stopped",
		"--security-opt", "no-new-privileges", "--pids-limit", "1024", "--shm-size", "256m", "--stop-timeout", "60",
		"--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
		"--label", databaseLabel+"owner="+owner, "--label", databaseLabel+"name="+name,
		"--env-file", env,
		"--mount", fmt.Sprintf("type=volume,source=%s,target=%s,volume-label=%sowner=%s,volume-label=%sname=%s", databaseVolume(dir, name), engine.dataPath, databaseLabel, owner, databaseLabel, name),
		"--health-cmd", engine.health, "--health-interval", "5s", "--health-timeout", "5s", "--health-retries", "12", "--health-start-period", "2m",
		"--", db.Image)
	return err
}

func (s service) lockDatabase(name string) (func(), error) {
	unlock, err := lockFile(filepath.Join(s.store.dir, "database-"+name+".lock"), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return nil, errors.New("another action is in progress for this database")
	}
	return unlock, err
}

// Can be repeated after any failure. The container is disposable and the volume is not, so a
// missing container is created again on the same data. The caller holds the database's lock.
func (s service) startDatabase(ctx context.Context, name string, db database) error {
	if err := s.docker.ensureDatabaseNetwork(ctx, s.store.dir, name); err != nil {
		return err
	}
	_, err := s.docker.inspectDatabase(ctx, s.store.dir, name)
	if errors.Is(err, errNoContainer) {
		err = s.docker.createDatabase(ctx, s.store.dir, name, db)
	}
	if err != nil {
		return err
	}
	if err := s.docker.mutate(ctx, "start", databaseHost(s.store.dir, name)); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		c, err := s.docker.inspectDatabase(ctx, s.store.dir, name)
		if err == nil && databaseState(c, nil) == "running" {
			return nil
		}
		if err != nil && ctx.Err() == nil {
			return err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("Database %s did not become ready in time. Check the logs of container %s, then start it again.", name, databaseHost(s.store.dir, name))
		case <-ticker.C:
		}
	}
}

// Statements can run again on an app that already has its account and data.
func databaseSetup(engine, app, password string) string {
	user, schema := databaseUser(app), databaseSchema(app)
	if engine == "mysql" {
		// "_" is a wildcard in GRANT and would open other apps' schemas.
		pattern := strings.ReplaceAll(schema, "_", `\_`)
		return fmt.Sprintf("CREATE DATABASE IF NOT EXISTS `%s`;\nCREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY '%s';\nALTER USER '%s'@'%%' IDENTIFIED BY '%s' ACCOUNT UNLOCK;\nGRANT ALL PRIVILEGES ON `%s`.* TO '%s'@'%%';\n",
			schema, user, password, user, password, pattern, user)
	}
	// Postgres logs the text of a failing statement, which holds the password.
	return fmt.Sprintf(`SET log_min_error_statement = 'panic';
SELECT 'CREATE ROLE "%[1]s"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '%[1]s') \gexec
ALTER ROLE "%[1]s" WITH LOGIN PASSWORD '%[3]s';
SELECT 'CREATE DATABASE "%[2]s" OWNER "%[1]s"' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '%[2]s') \gexec
REVOKE ALL ON DATABASE "%[2]s", postgres, template1 FROM PUBLIC;
`, user, schema, password)
}

func (s service) setupAppDatabase(ctx context.Context, name, app string, db database) error {
	_, err := s.runDatabaseSQL(ctx, name, app, db, databaseSetup(db.Engine, app, db.Grants[app].Password))
	return err
}

func (s service) runDatabaseSQL(ctx context.Context, name, app string, db database, sql string) ([]byte, error) {
	c, err := s.docker.inspectDatabase(ctx, s.store.dir, name)
	if state := databaseState(c, err); state != "running" {
		return nil, fmt.Errorf("Database %s is not ready (%s). Start it in the panel, then try again.", name, state)
	}
	args := append([]string{"exec", "--interactive", databaseHost(s.store.dir, name)}, databaseEngines[db.Engine].exec...)
	// Never return command output to the client. It can quote a password.
	out, err := s.docker.build(ctx, strings.NewReader(sql), "docker", args...)
	if err != nil {
		return nil, fmt.Errorf("Database %s could not update the account for %s. Check that it is running, then try again.", name, app)
	}
	return out, nil
}

// A previous deployment may have saved its password. Lock the login before
// terminating sessions, without removing the database or its owner.
func (s service) revokeDatabaseLogin(ctx context.Context, name, app string, db database) error {
	user := databaseUser(app)
	if db.Engine == "postgres" {
		sql := fmt.Sprintf(`SELECT 'ALTER ROLE "%[1]s" NOLOGIN' WHERE EXISTS (SELECT FROM pg_roles WHERE rolname = '%[1]s') \gexec
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '%[1]s';
`, user)
		_, err := s.runDatabaseSQL(ctx, name, app, db, sql)
		return err
	}
	sql := fmt.Sprintf("ALTER USER IF EXISTS '%[1]s'@'%%' ACCOUNT LOCK;\nSELECT ID FROM performance_schema.processlist WHERE USER = '%[1]s';\n", user)
	out, err := s.runDatabaseSQL(ctx, name, app, db, sql)
	if err != nil {
		return err
	}
	var kill strings.Builder
	for _, id := range strings.Fields(string(out)) {
		n, err := strconv.ParseUint(id, 10, 64)
		if err != nil {
			return errors.New("could not read database sessions")
		}
		fmt.Fprintf(&kill, "KILL CONNECTION %d;\n", n)
	}
	if kill.Len() != 0 {
		_, err = s.runDatabaseSQL(ctx, name, app, db, kill.String())
	}
	return err
}

// Recreates the container with or without the database. Previous stays, as in setStorage.
func (s service) setDatabase(ctx context.Context, st *state, app, name string) error {
	a, ok := st.Apps[app]
	if !ok {
		return errMissing
	}
	if err := st.mayLink(app, name, a.Current.Env); err != nil {
		return err
	}
	if err := st.claimApp(app); err != nil {
		return err
	}
	a.Database = name
	a.Current.At = time.Now().UTC()
	a.label = "database"
	return s.change(ctx, st, app, "replace", a)
}

// Holds no credential, host or URL, so every signed-in client may read it.
type databaseView struct {
	Name         string   `json:"name"`
	Engine       string   `json:"engine"`
	Kind         string   `json:"kind"`
	State        string   `json:"state"`
	ApprovedApps []string `json:"approvedApps"`
	LinkedApps   []string `json:"linkedApps"`
}

type databaseListView struct {
	Databases []databaseView `json:"databases"`
}

func (s service) databaseView(ctx context.Context, st *state, name string) databaseView {
	db := st.Databases[name]
	v := databaseView{Name: name, Engine: db.Engine, Kind: "external", State: "external", ApprovedApps: []string{}, LinkedApps: st.linkedApps(name)}
	if !db.external() {
		c, err := s.docker.inspectDatabase(ctx, s.store.dir, name)
		v.Kind, v.State = "managed", databaseState(c, err)
	}
	for app := range db.Grants {
		v.ApprovedApps = append(v.ApprovedApps, app)
	}
	slices.Sort(v.ApprovedApps)
	return v
}

func (st *state) linkedApps(name string) []string {
	apps := []string{}
	for _, app := range sortedNames(st.Apps) {
		if st.Apps[app].Database == name {
			apps = append(apps, app)
		}
	}
	return apps
}

func (s service) databaseList(ctx context.Context, st *state) databaseListView {
	names := make([]string, 0, len(st.Databases))
	for name := range st.Databases {
		names = append(names, name)
	}
	slices.Sort(names)
	list := databaseListView{Databases: []databaseView{}}
	for _, name := range names {
		list.Databases = append(list.Databases, s.databaseView(ctx, st, name))
	}
	return list
}

// portalRoute checked the session without the lock. Its answer under the lock is final.
func (s service) adminAccess(r *http.Request, fn func(*state) error) error {
	return s.store.access(func(st *state) error {
		if ok, browser := authorized(r, st); !ok || !browser || !exactOrigin(r, st.Config) {
			return errors.New("sign in again")
		}
		return fn(st)
	})
}

// Changes one existing database and saves it.
func (s service) editDatabase(r *http.Request, name string, edit func(*state, *database) error) error {
	return s.adminAccess(r, func(st *state) error {
		db, ok := st.Databases[name]
		if !ok {
			return errNoDatabase
		}
		if err := edit(st, &db); err != nil {
			return err
		}
		st.Databases[name] = db
		return s.store.save(st)
	})
}

func (s service) addDatabase(ctx context.Context, r *http.Request, name, engine, rawURL string) error {
	if len(name) > 32 || !labelPattern.MatchString(name) {
		return errors.New("Enter a database name of up to 32 lowercase letters, digits and dashes.")
	}
	db := database{Engine: engine, URL: rawURL}
	if rawURL != "" {
		found, err := parseDatabaseURL(rawURL)
		if err != nil {
			return err
		}
		if engine != "" && engine != found {
			return errors.New("The URL is for another database engine.")
		}
		db.Engine = found
	} else {
		known, ok := databaseEngines[engine]
		if !ok {
			return errors.New("Choose postgres or mysql, or enter a connection URL.")
		}
		db.Image, db.Password = known.image, secret()
	}
	unlock, err := s.lockDatabase(name)
	if err != nil {
		return err
	}
	defer unlock()
	// Saved before Docker writes the password into a volume that outlives this request.
	err = s.adminAccess(r, func(st *state) error {
		if _, ok := st.Databases[name]; ok {
			return errors.New("A database with this name already exists.")
		}
		if st.Databases == nil {
			st.Databases = map[string]database{}
		}
		st.Databases[name] = db
		return s.store.save(st)
	})
	if err != nil || db.external() {
		return err
	}
	if err := s.startDatabase(ctx, name, db); err != nil {
		return fmt.Errorf("Database %s was added but is not running. Start it to try again: %w", name, err)
	}
	return nil
}

func (s service) databaseAction(ctx context.Context, r *http.Request, name, action string) error {
	if !labelPattern.MatchString(name) {
		return errNoDatabase
	}
	unlock, err := s.lockDatabase(name)
	if err != nil {
		return err
	}
	defer unlock()
	var db database
	err = s.adminAccess(r, func(st *state) error {
		var ok bool
		if db, ok = st.Databases[name]; !ok {
			return errNoDatabase
		}
		if action != "forget" {
			return nil
		}
		// Forgetting a managed database would lose the password of a volume that still exists.
		if !db.external() {
			return errors.New("Only external databases can be removed. Stop this one instead; its data is kept.")
		}
		if len(db.Grants) > 0 {
			return errors.New("Remove every app's approval for this database first.")
		}
		delete(st.Databases, name)
		return s.store.save(st)
	})
	if err != nil || action == "forget" {
		return err
	}
	if db.external() {
		return errors.New("p0server does not run this database. Start or stop it at its provider.")
	}
	switch action {
	case "start":
		return s.startDatabase(ctx, name, db)
	case "stop":
		if _, err := s.docker.inspectDatabase(ctx, s.store.dir, name); err != nil {
			return err
		}
		return s.docker.mutate(ctx, "stop", databaseHost(s.store.dir, name))
	}
	return errors.New("invalid action")
}

func (s service) setGrant(ctx context.Context, r *http.Request, name, app string, approved bool) error {
	if !appPattern.MatchString(app) {
		return errors.New("invalid app name")
	}
	return s.adminAccess(r, func(st *state) error {
		db, ok := st.Databases[name]
		if !ok {
			return errNoDatabase
		}
		if !approved && st.Apps[app].Database == name {
			return fmt.Errorf("Unlink %s from this database first.", app)
		}
		// A deployment that is linking this app holds the claim until its link is saved.
		if err := st.claimApp(app); err != nil {
			return err
		}
		if _, ok := db.Grants[app]; ok == approved {
			return nil
		}
		if approved {
			if db.Grants == nil {
				db.Grants = map[string]databaseGrant{}
			}
			grant := databaseGrant{}
			if !db.external() {
				grant.Password = secret()
			}
			db.Grants[app] = grant
			st.Databases[name] = db
			return s.store.save(st)
		}
		if db.external() {
			delete(db.Grants, app)
			return s.store.save(st)
		}
		// Keep the app claim, but let other apps use the server while Docker runs.
		// Managed databases cannot be deleted or switched to another engine.
		st.writer.unlock()
		st.writer.unlock = nil
		if err := s.revokeDatabaseLogin(ctx, name, app, db); err != nil {
			return err
		}
		return s.editDatabase(r, name, func(_ *state, fresh *database) error {
			delete(fresh.Grants, app)
			return nil
		})
	})
}

func (s service) registerDatabases(mux *http.ServeMux) {
	view := func(ctx context.Context, name string) (any, error) {
		st, err := s.store.read()
		if err != nil {
			return nil, errors.New("could not read state")
		}
		return s.databaseView(ctx, &st, name), nil
	}
	mux.HandleFunc("GET "+databasePath, func(w http.ResponseWriter, r *http.Request) {
		st, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", errors.New("could not read state"))
			return
		}
		if valid, _ := authorized(r, &st); !valid {
			apiError(w, 401, "failed", errors.New("authentication required"))
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		respond(w, 200, s.databaseList(ctx, &st))
	})
	s.portalRoute(mux, "GET /api/portal/databases", func(ctx context.Context, _ http.ResponseWriter, _ *http.Request, st state) (any, error) {
		return s.databaseList(ctx, &st).Databases, nil
	})
	s.portalRoute(mux, "POST /api/portal/databases", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			Name   string `json:"name"`
			Engine string `json:"engine"`
			URL    string `json:"url"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if err := s.addDatabase(ctx, r, body.Name, body.Engine, body.URL); err != nil {
			return nil, err
		}
		return view(ctx, body.Name)
	})
	s.portalRoute(mux, "POST /api/portal/databases/{name}/actions", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			Action string `json:"action"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		err := s.databaseAction(ctx, r, r.PathValue("name"), body.Action)
		return okBody{err == nil}, err
	})
	s.portalRoute(mux, "POST /api/portal/databases/{name}/url", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			URL string `json:"url"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		engine, err := parseDatabaseURL(body.URL)
		if err != nil {
			return nil, err
		}
		err = s.editDatabase(r, r.PathValue("name"), func(_ *state, db *database) error {
			if !db.external() {
				return errors.New("p0server manages this database's address.")
			}
			if engine != db.Engine {
				return errors.New("The URL is for another database engine.")
			}
			db.URL = body.URL
			return nil
		})
		if err != nil {
			return nil, err
		}
		return view(ctx, r.PathValue("name"))
	})
	s.portalRoute(mux, "POST /api/portal/databases/{name}/grants", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			App      string `json:"app"`
			Approved *bool  `json:"approved"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Approved == nil {
			return nil, errors.New("approved is required")
		}
		name := r.PathValue("name")
		err := s.setGrant(ctx, r, name, body.App, *body.Approved)
		if err != nil {
			return nil, err
		}
		return view(ctx, name)
	})
	s.portalRoute(mux, "POST /api/portal/apps/{name}/database", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			Database *string `json:"database"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Database == nil {
			return nil, errors.New("database is required")
		}
		err := s.adminAccess(r, func(st *state) error { return s.setDatabase(ctx, st, r.PathValue("name"), *body.Database) })
		return okBody{err == nil}, err
	})
}
