package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

var (
	appPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)
	labelPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	// One label (web) or two (api.shop), so the wildcard DNS record can carry groups.
	subdomainPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$`)
	imagePattern       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$`)
	imageIDPattern     = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	containerIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
	envPattern         = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	errConflict        = errors.New("subdomain already in use")
	errMissing         = errors.New("app not found")
)

type source struct {
	Kind  string `json:"_tag"`
	Image string `json:"image"`
}
type deployInput struct {
	RequireSignIn *bool             `json:"requireSignIn"`
	Name          string            `json:"name"`
	Source        source            `json:"source"`
	Port          *int              `json:"port"`
	HostPort      *int              `json:"hostPort"`
	Env           map[string]string `json:"env"`
	Subdomain     *string           `json:"subdomain"`
	Storage       []string          `json:"storage"`  // nil keeps the current paths
	Database      *string           `json:"database"` // nil keeps the current link, "" removes it
}

func (i deployInput) validate() error {
	if !appPattern.MatchString(i.Name) || i.Source.Kind != "image" || !imagePattern.MatchString(i.Source.Image) {
		return errors.New("invalid app name or image source")
	}
	for _, p := range []*int{i.Port, i.HostPort} {
		if p != nil && (*p < 1 || *p > 65535) {
			return errors.New("invalid port")
		}
	}
	for key, value := range i.Env {
		if !envPattern.MatchString(key) || strings.ContainsAny(value, "\r\n\x00") {
			return errors.New("invalid environment variable")
		}
	}
	return validStorage(i.Storage)
}

func validDomain(domain string) bool {
	return len(domain) <= 125 && validHostname(domain)
}

func validHostname(domain string) bool {
	if len(domain) > 253 || !strings.Contains(domain, ".") {
		return false
	}
	for _, label := range strings.Split(domain, ".") {
		if !labelPattern.MatchString(label) {
			return false
		}
	}
	return true
}

func (c config) url(label string) string {
	if label == "" || c.BaseDomain == "" {
		return ""
	}
	scheme := "http://"
	if c.TLS {
		scheme = "https://"
	}
	return scheme + label + "." + c.BaseDomain
}

func (st *state) available(label, name string) error {
	if !subdomainPattern.MatchString(label) {
		return errors.New("subdomain must be one or two lowercase DNS labels, such as web or api.shop")
	}
	if label == st.Config.Admin {
		return errConflict
	}
	// An app that had the name before it was reserved keeps working.
	if label == cnameLabel && st.Apps[name].Subdomain != label {
		return errReserved
	}
	for other, a := range st.Apps {
		if slices.Contains(a.Domains, label+"."+st.Config.BaseDomain) {
			return errDomainConflict
		}
		if other != name && a.Subdomain == label {
			return errConflict
		}
	}
	return nil
}

type service struct {
	traffic *trafficBuffer
	updater *serverUpdater
	store   store
	docker  docker
	listen  string
	run     command
	metrics *metrics
	builds  *builds
	// Last known port per container ID, for snippet; nil keeps nothing.
	routes *sync.Map
	// Called before a build reports ready; nil skips the wait (tests).
	awaitHTTPS func(url string) bool
	// Where domain checks look; nil uses the real network, tests set it.
	probe *domainProbe
}

// An explicit redirect, because a wildcard http:// site elsewhere in the Caddyfile
// would otherwise take plain HTTP requests before Caddy's automatic redirect.
func redirect(routes *strings.Builder, c config, label string) {
	if c.TLS {
		host := label + "." + c.BaseDomain
		fmt.Fprintf(routes, "http://%s {\n redir https://%s{uri} 308\n}\n", host, host)
	}
}

func (s service) snippet(ctx context.Context, st *state, unavailable string) []byte {
	routes, _ := s.renderSnippet(ctx, st, unavailable, "")
	return routes
}

// Only a replacement must positively verify its new route. Normal reconciliation
// can still render a 503 for an unavailable app without taking other apps down.
func (s service) renderSnippet(ctx context.Context, st *state, unavailable, candidate string) ([]byte, error) {
	var routes strings.Builder
	routes.WriteString("# Managed by p0server\n")
	if st.Config.BaseDomain == "" {
		return []byte(routes.String()), nil
	}
	crowdSec := st.Config.crowdSecHandlers()
	if st.Config.Admin != "" {
		redirect(&routes, st.Config, st.Config.Admin)
		fmt.Fprintf(&routes, "%s {\n", strings.TrimPrefix(st.Config.url(st.Config.Admin), "https://"))
		if crowdSec != "" {
			routes.WriteString(" route {\n" + crowdSec)
		}
		fmt.Fprintf(&routes, " reverse_proxy %s {\n  header_up -X-P0s-*\n  header_up X-Real-IP {remote_host}\n }\n", s.listen)
		if crowdSec != "" {
			routes.WriteString(" }\n")
		}
		routes.WriteString("}\n")
	}
	names := make([]string, 0, len(st.Apps))
	for name := range st.Apps {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		a := st.Apps[name]
		address := strings.TrimPrefix(st.Config.url(a.Subdomain), "https://")
		redirect(&routes, st.Config, a.Subdomain)
		for _, domain := range a.Domains {
			fmt.Fprintf(&routes, "http://%s {\n redir https://%s{uri} 308\n}\n", domain, domain)
			address += ", " + domain
		}
		fmt.Fprintf(&routes, "%s {\n", address)
		port := 0
		if name != unavailable {
			var err error
			port, err = s.routePort(ctx, name, a, name == candidate)
			if err != nil {
				return nil, err
			}
		}
		if port != 0 {
			if !a.AnalyticsSince.IsZero() {
				writeTrafficLog(&routes, s.listen)
			}
			routes.WriteString(" route {\n")
			// Many app servers read "_" in a header name as "-", and older Caddy passes both on.
			for _, prefix := range []string{"X-P0s-", "X-P0s_", "X_P0s-", "X_P0s_"} {
				fmt.Fprintf(&routes, "  request_header -%s*\n", prefix)
			}
			if a.CloudflareOnly && len(a.Domains) > 0 {
				writeCloudflareOnly(&routes, a.Domains)
			}
			if a.WAF {
				writeWAF(&routes, a.BlockedIPs)
			}
			routes.WriteString(crowdSec)
			if a.SignInKey != "" {
				fmt.Fprintf(&routes, `  @sign_in path /__p0s/login /__p0s/finish /__p0s/logout
  reverse_proxy @sign_in %s {
   header_up X-P0s-App %s
  }
  forward_auth %s {
   uri /__p0s/check
   header_up X-P0s-App %s
   copy_headers X-P0s-Email X-P0s-Username
  }
`, s.listen, name, s.listen, name)
			}
			// Caddy 2.6 reads an empty replacement as "set the header to the pattern".
			// $9 names no group, so it expands to nothing on every version.
			fmt.Fprintf(&routes, `  reverse_proxy 127.0.0.1:%d {
   header_up Cookie "(^|;[ \t]*)__Host-p0s(-app|-flow|-oauth)?[ \t]*=[^;]*" "$9"
   header_down Set-Cookie "^[ \t]*__Host-p0s(-app|-flow|-oauth)?[ \t]*=.*$" "$9"
  }
 }
`, port)
		} else {
			routes.WriteString(" respond \"App unavailable\" 503\n")
		}
		routes.WriteString("}\n")
	}
	return []byte(routes.String()), nil
}

const routeGrace = time.Minute

type knownRoute struct {
	port int
	seen time.Time
}

// Returns the port to route to, or 0. When Docker cannot answer, a route lasts for
// routeGrace, and only on a port Docker will not hand to another container meanwhile.
func (s service) routePort(ctx context.Context, name string, a app, candidate bool) (int, error) {
	c, err := s.docker.inspect(ctx, name, a.ID)
	if candidate {
		if err != nil {
			return 0, fmt.Errorf("verify replacement before switching traffic: %w", err)
		}
		if c.State.Status != "running" || c.RestartCount != 0 || (c.State.Health != nil && c.State.Health.Status != "healthy") || (a.Current.Port != 0 && c.port(a.Current.Port) == 0) {
			return 0, errors.New("The replacement lost readiness before cutover. Traffic was not switched.")
		}
	}
	if s.routes != nil && err != nil && !errors.Is(err, errNoContainer) {
		if last, ok := s.routes.Load(a.ID); ok && time.Since(last.(knownRoute).seen) < routeGrace {
			return last.(knownRoute).port, nil
		}
	}
	port := 0
	if err == nil && c.State.Status == "running" {
		port = c.port(a.Current.Port)
	}
	if s.routes != nil {
		if port != 0 && (a.Current.HostPort != 0 || port >= firstAppPort && port <= lastAppPort) {
			s.routes.Store(a.ID, knownRoute{port, time.Now()})
		} else {
			s.routes.Delete(a.ID)
		}
	}
	return port, nil
}

func (s service) caddy(ctx context.Context, st *state, action string) error {
	out, err := s.run(ctx, "caddy", action, "--config", st.CaddyConfig, "--adapter", "caddyfile")
	if err == nil {
		return nil
	}
	message := strings.ToLower(string(out))
	if strings.Contains(message, "ambiguous site") || strings.Contains(message, "duplicate site") {
		return errConflict
	}
	// Caddy can echo secrets from imported files, including the CrowdSec bouncer key.
	return fmt.Errorf("caddy %s failed; check the Caddyfile and installed modules on the server", action)
}

func (s service) apply(ctx context.Context, st *state) error {
	return s.applySnippet(ctx, st, s.snippet(ctx, st, ""))
}

type routeRestoreError struct{ error }

func (e *routeRestoreError) Unwrap() error { return e.error }

func (s service) applySnippet(ctx context.Context, st *state, snippet []byte) error {
	if err := st.validateDomains(); err != nil {
		return err
	}
	if err := st.validateSignIn(); err != nil {
		return err
	}
	previous, err := os.ReadFile(st.Snippet)
	if err != nil {
		return fmt.Errorf("read Caddy snippet: %w", err)
	}
	commit, cleanup, err := s.store.prepare(st)
	if err != nil {
		return err
	}
	defer cleanup()
	// The service owns this file. It only needs read access to the containing directory.
	restore := func(reload bool) (err error) {
		defer func() {
			if reload && err != nil {
				err = &routeRestoreError{err}
			}
		}()
		if err := writeSnippet(st.Snippet, previous); err != nil {
			return err
		}
		if reload {
			repair, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			return s.caddy(repair, st, "reload")
		}
		return nil
	}
	if err := writeSnippet(st.Snippet, snippet); err != nil {
		return errors.Join(err, restore(false))
	}
	if err := s.caddy(ctx, st, "validate"); err != nil {
		return errors.Join(err, restore(false))
	}
	if err := s.checkHosts(ctx, st); err != nil {
		return errors.Join(err, restore(false))
	}
	if err := s.caddy(ctx, st, "reload"); err != nil {
		return errors.Join(err, restore(true))
	}
	if err := commit(); err != nil {
		return errors.Join(err, restore(true))
	}
	return nil
}

// Keep existing blocks allocated so an out-of-space write can restore the old snippet.
func writeSnippet(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return storageError("write routes", err)
	}
	if err := f.Truncate(int64(len(data))); err != nil {
		return storageError("write routes", err)
	}
	if err := f.Sync(); err != nil {
		return storageError("write routes", err)
	}
	return nil
}

func (s service) deploy(ctx context.Context, st *state, i deployInput) error {
	if err := i.validate(); err != nil {
		return err
	}
	if st.Config.BaseDomain == "" {
		return errors.New("set base-domain before deploying")
	}
	a, exists := st.Apps[i.Name]
	revision := revision{Image: i.Source.Image, At: time.Now().UTC(), PortAutomatic: true}
	if exists {
		revision.Port, revision.HostPort, revision.Env = a.Current.Port, a.Current.HostPort, a.Current.Env
		revision.PortAutomatic = a.Current.PortAutomatic
		if revision.Image != a.Current.Image {
			revision.Port = 0
			revision.PortAutomatic = true
		}
		previous := a.Current
		a.Previous = &previous
	} else {
		a.Subdomain = i.Name
	}
	if i.Subdomain != nil && *i.Subdomain != a.Subdomain {
		a.Subdomain = *i.Subdomain
		if a.SignInKey != "" {
			a.SignInKey = secret()
		}
	}
	if err := st.available(a.Subdomain, i.Name); err != nil {
		return err
	}
	if i.Port != nil {
		revision.Port = *i.Port
		revision.PortAutomatic = false
	}
	if i.HostPort != nil {
		revision.HostPort = *i.HostPort
	}
	if i.Env != nil {
		revision.Env = i.Env
	}
	if i.Storage != nil {
		a.Storage = slices.Clone(i.Storage)
	}
	if i.Database != nil {
		a.Database = *i.Database
	}
	if err := st.mayLink(i.Name, a.Database, revision.Env); err != nil {
		return err
	}
	if i.RequireSignIn != nil {
		a.setSignIn(*i.RequireSignIn)
	}
	if a.SignInKey != "" && !st.signInReady() {
		return errSignInConfig
	}
	if err := st.claimApp(i.Name); err != nil {
		return err
	}
	if err := st.prepareApp(i.Name, a.Subdomain, func() error { return s.docker.image(ctx, &revision) }); err != nil {
		return err
	}
	a.Current = revision
	a.label = "deploy"
	if err := s.change(ctx, st, i.Name, "replace", a); err != nil {
		return err
	}
	s.pruneKept(ctx, st, i.Name)
	return nil
}

// A moving registry tag can leave the old image dangling after a pull. Pin
// its immutable ID under a local, per-installation name before deleting the
// container. Built images already have unique tags protected by pruneKept.
func (s service) rollbackRepository(name string) string {
	return "localhost/p0s-rollback/" + deploymentOwner(s.store.dir) + "/" + name
}

func (s service) rollbackTag(name string, a app) string {
	r := a.Previous
	if r == nil || r.ImageID == a.Current.ImageID || isBuiltImage(r.Image) || !imageIDPattern.MatchString(r.ImageID) {
		return ""
	}
	return s.rollbackRepository(name) + ":" + strings.TrimPrefix(r.ImageID, "sha256:")
}

// A rollback can make our pin the only tag on a running image. Keep it until
// that ID has left both slots. Never remove a user's registry tag or image by ID.
func (s service) pruneRollbackTags(name string, keep app) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	repo := s.rollbackRepository(name)
	out, err := s.docker.call(ctx, "image", "ls", "--no-trunc", "--format", "{{.Tag}} {{.ID}}", repo)
	if err != nil {
		fmt.Fprintln(os.Stderr, "p0s: could not list rollback images for", name, err)
		return
	}
	for line := range strings.Lines(string(out)) {
		tag, id, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok || !imageIDPattern.MatchString(id) || id != "sha256:"+tag || id == keep.Current.ImageID || (keep.Previous != nil && id == keep.Previous.ImageID) {
			continue
		}
		if _, err := s.docker.call(ctx, "image", "rm", "--", repo+":"+tag); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: could not remove rollback tag for", name, err)
		}
	}
}

// Drops built images no revision of the app can go back to.
func (s service) pruneKept(ctx context.Context, st *state, name string) {
	var keep []string
	for _, a := range st.Apps {
		keep = append(keep, a.Current.Image)
		if a.Previous != nil {
			keep = append(keep, a.Previous.Image)
		}
	}
	s.pruneBuilds(ctx, name, keep...)
}

func (s service) action(ctx context.Context, st *state, name, action string) error {
	a, ok := st.Apps[name]
	if !ok {
		return errMissing
	}
	if err := st.claimApp(name); err != nil {
		return err
	}
	switch action {
	case "start", "stop", "restart":
		return s.change(ctx, st, name, action, a)
	case "remove":
		if err := s.change(ctx, st, name, action, a); err != nil {
			return err
		}
		s.pruneKept(ctx, st, name)
		return nil
	case "redeploy":
		a.label = action
		previous := a.Current
		if err := st.prepareApp(name, a.Subdomain, func() error { return s.docker.image(ctx, &a.Current) }); err != nil {
			return err
		}
		a.Previous = &previous
	case "rollback":
		a.label = action
		if a.Previous == nil {
			return errors.New("no previous deployment")
		}
		previous := a.Current
		a.Current = *a.Previous
		a.Previous = &previous
	default:
		return errors.New("invalid action")
	}
	a.Current.At = time.Now().UTC()
	if err := s.change(ctx, st, name, "replace", a); err != nil {
		return err
	}
	s.pruneKept(ctx, st, name)
	return nil
}

// Recreates the container from the same image with a new environment.
func (s service) setEnv(ctx context.Context, st *state, name string, env map[string]string) error {
	a, ok := st.Apps[name]
	if !ok {
		return errMissing
	}
	check := deployInput{Name: name, Source: source{Kind: "image", Image: a.Current.Image}, Env: env}
	if err := check.validate(); err != nil {
		return err
	}
	if err := st.claimApp(name); err != nil {
		return err
	}
	previous := a.Current
	a.Previous = &previous
	a.Current.Env, a.Current.At = env, time.Now().UTC()
	if a.Current.PortAutomatic {
		if err := st.prepareApp(name, a.Subdomain, func() error { return s.docker.inspectImage(ctx, a.Current.ImageID, &a.Current) }); err != nil {
			return err
		}
	}
	a.label = "environment"
	return s.change(ctx, st, name, "replace", a)
}

// Fixed host ports a deployment or rollback may publish. A rollback revision has no container.
func (st *state) fixedPorts() map[int]bool {
	ports := map[int]bool{}
	for _, a := range st.Apps {
		for _, port := range a.fixedPorts() {
			ports[port] = true
		}
	}
	return ports
}

func (a app) fixedPorts() []int {
	var ports []int
	if a.Current.HostPort != 0 {
		ports = append(ports, a.Current.HostPort)
	}
	if a.Previous != nil && a.Previous.HostPort != 0 {
		ports = append(ports, a.Previous.HostPort)
	}
	return ports
}

func (a *app) record(action string) {
	a.History = append(slices.Clone(a.History), event{Action: action, Image: a.Current.Image, At: time.Now().UTC()})
	if extra := len(a.History) - 20; extra > 0 {
		a.History = a.History[extra:]
	}
}

func (s service) change(ctx context.Context, st *state, name, action string, next app) (err error) {
	old, exists := st.Apps[name]
	label := next.label
	if label == "" {
		label = action
	}
	var wasRunning, changed, quiesced, gone, restart, stopped bool
	var created, marker string
	if action == "replace" {
		// Also here, because a rollback brings back older variables.
		if err = st.mayLink(name, next.Database, next.Current.Env); err != nil {
			return err
		}
		// Re-pulling an unchanged tag must not evict the last different release.
		if (label == "redeploy" || label == "deploy") && old.Previous != nil &&
			old.Current.ImageID == next.Current.ImageID && old.Current.Image == next.Current.Image &&
			old.Current.Port == next.Current.Port && old.Current.HostPort == next.Current.HostPort &&
			old.Current.PortAutomatic == next.Current.PortAutomatic && maps.Equal(old.Current.Env, next.Current.Env) {
			next.Previous = old.Previous
		}
		next.link = st.databaseLink(s.store.dir, name, next.Database)
	}
	requests := st.PortRequests
	if len(old.Storage)+len(next.Storage)+len(old.PublicPorts)+len(next.PublicPorts) > 0 {
		if restart, err = s.clearCandidates(ctx, name, old.ID); err != nil {
			return err
		}
	}
	if exists {
		c, err := s.docker.inspect(ctx, name, old.ID)
		gone = errors.Is(err, errNoContainer)
		if gone && action != "replace" && action != "remove" {
			return errors.New("This app's container was deleted from Docker. Redeploy the app to recreate it.")
		}
		if err != nil && !gone {
			return err
		}
		if m := next.migration; m != nil {
			if gone || c.State.Status != "running" && c.State.Status != "exited" {
				return errors.New("The app needs a running or stopped container to copy its files.")
			}
			for _, mount := range c.Mounts {
				if mount.Destination != m.folder && within(mount.Destination, m.folder) {
					return fmt.Errorf("Storage would hide the nested mount at %s. Choose that folder instead.", mount.Destination)
				}
			}
		}
		wasRunning = c.State.Status == "running" || c.State.Status == "restarting"
	}
	restart = restart || wasRunning
	defer func() {
		if err == nil {
			return
		}
		var startup *startupError
		if errors.As(err, &startup) {
			startup.output = st.redact(startup.output)
		}
		repair, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		if stopped {
			err = errors.Join(err, s.restoreStopped(repair, st, old.ID, created, marker, restart))
			return
		}
		if exists {
			st.Apps[name] = old
			if action == "remove" {
				st.PortRequests = requests
			}
			if changed {
				restore := "stop"
				if wasRunning {
					restore = "start"
				}
				err = errors.Join(err, s.docker.mutate(repair, restore, old.ID))
			}
		} else {
			delete(st.Apps, name)
		}
		var restoreErr error
		var uncertainRoutes *routeRestoreError
		if quiesced || changed || errors.As(err, &uncertainRoutes) {
			// Docker can assign another port when a container is restarted.
			restoreErr = s.apply(repair, st)
			err = errors.Join(err, restoreErr)
		}
		if created != "" {
			if restoreErr == nil {
				removeErr := s.docker.mutate(repair, "rm", created)
				if removeErr == nil && marker != "" {
					os.Remove(marker)
				}
				err = errors.Join(err, removeErr)
			} else {
				fmt.Fprintf(os.Stderr, "p0s: retained candidate %s for %s because previous routes could not be restored\n", created, name)
			}
		}
	}()
	quiesce := func() error {
		if !wasRunning || old.Current.Port == 0 {
			return nil
		}
		// Unpublish before Docker can release a port that another process might reuse.
		if err := s.applySnippet(ctx, st, s.snippet(ctx, st, name)); err != nil {
			return err
		}
		quiesced = true
		return nil
	}
	if action != "start" && action != "replace" {
		if err = quiesce(); err != nil {
			return err
		}
	}
	switch action {
	case "replace":
		if wasRunning && next.Current.HostPort != 0 && next.Current.HostPort == old.Current.HostPort {
			return errors.New("The current app still uses this fixed host port. Choose a different host port, or stop the app before replacing it.")
		}
		if err = st.checkPublicPorts(name, next); err != nil {
			return err
		}
		// Two containers must never write to the same volumes or publish the same port, so such an app
		// goes offline until its new container is ready. This also proves that a closed port is closed:
		// the old container has stopped before the change is saved.
		exclusive := exists && !gone && (next.migration != nil || len(old.Storage)+len(old.PublicPorts) > 0)
		start := func() error {
			if m := next.migration; m != nil {
				if err := s.docker.copyFolder(ctx, old.ID, created, m.folder); err != nil {
					return err
				}
				next.migration = nil
			}
			if err := s.docker.mutate(ctx, "start", created); err != nil {
				return err
			}
			return s.docker.waitReady(ctx, name, created, next.Current.Port)
		}
		err = st.prepareApp(name, next.Subdomain, func() error {
			if next.link.network != "" {
				if next.Database != old.Database {
					if err := s.setupAppDatabase(ctx, next.Database, name, st.Databases[next.Database]); err != nil {
						return err
					}
				}
				if err := s.docker.ensureDatabaseNetwork(ctx, s.store.dir, next.Database); err != nil {
					return err
				}
			}
			var createErr error
			created, createErr = s.docker.create(ctx, s.store.dir, name, next, st.fixedPorts())
			if createErr != nil {
				return createErr
			}
			// A created but never started container cannot auto-restart. Journal before start.
			marker = filepath.Join(s.store.dir, "candidate-"+created)
			record := name + "\n" + old.ID
			if exclusive && restart {
				record += markerRestart
			}
			if err := atomicWrite(marker, []byte(record), 0600); err != nil {
				return err
			}
			if m := next.migration; m != nil {
				if err := m.checkVolume(ctx, s.docker); err != nil {
					return err
				}
			}
			// A second network, because an internal one can neither publish ports nor reach the internet.
			if next.link.network != "" {
				if _, err := s.docker.call(ctx, "network", "connect", "--", next.link.network, created); err != nil {
					return fmt.Errorf("connect the app to its database network: %w", err)
				}
			}
			if exclusive {
				return nil
			}
			return start()
		})
		if err != nil {
			return err
		}
		if exclusive {
			// Still under the state lock, so reconcile cannot publish the old route again before the stop.
			if err = quiesce(); err != nil {
				return err
			}
			stopped = true
			// Docker finishes a stop it has begun. Wait for it even when the caller is gone, so that
			// a repair does not start the container too early.
			stopping, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			err = s.docker.mutate(stopping, "stop", old.ID)
			cancel()
			if err != nil {
				return err
			}
			if err = st.prepareApp(name, next.Subdomain, start); err != nil {
				return err
			}
		}
		// Other apps may have changed while the state was unlocked.
		if err = st.checkPublicPorts(name, next); err != nil {
			return err
		}
		next.ID = created
		next.record(label)
		st.Apps[name] = next
	case "remove":
		if wasRunning {
			changed = true
			if err = s.docker.mutate(ctx, "stop", old.ID); err != nil {
				return err
			}
		}
		delete(st.Apps, name)
		st.cancelPortRequests(name)
	default:
		changed = true
		if err = s.docker.mutate(ctx, action, old.ID); err != nil {
			return err
		}
		next.record(label)
		st.Apps[name] = next
	}
	priorTag, keepTag := s.rollbackTag(name, old), s.rollbackTag(name, st.Apps[name])
	if keepTag != "" && keepTag != priorTag && !gone {
		if _, err = s.docker.call(ctx, "image", "tag", "--", next.Previous.ImageID, keepTag); err != nil {
			return fmt.Errorf("keep previous image for rollback: %w", err)
		}
		defer func() {
			if err != nil {
				s.pruneRollbackTags(name, old)
			}
		}()
	}
	candidate := ""
	if action == "replace" {
		candidate = name
	}
	routes, err := s.renderSnippet(ctx, st, "", candidate)
	if err != nil {
		return err
	}
	if err = s.applySnippet(ctx, st, routes); err != nil {
		return err
	}
	if marker != "" {
		os.Remove(marker)
	}
	if exists && (action == "replace" || action == "remove") {
		keep := st.Apps[name]
		retire := func() {
			if old.Previous != nil || action == "remove" {
				defer s.pruneRollbackTags(name, keep)
			}
			if gone {
				return
			}
			if action == "replace" && wasRunning && !stopped {
				stop, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				_, stopErr := s.docker.call(stop, "stop", "--time", "10", "--", old.ID)
				cancel()
				if stopErr != nil {
					fmt.Fprintln(os.Stderr, "p0s: graceful stop failed, removing retired container", old.ID, stopErr)
				}
			}
			cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if cleanupErr := s.docker.mutate(cleanup, "rm", old.ID); cleanupErr != nil {
				// State is already committed. Leave a diagnostic for the operator.
				fmt.Fprintf(os.Stderr, "p0s: committed %s for %s, could not remove old container %s\n", action, name, old.ID)
			}
		}
		if action == "replace" && st.writer != nil && st.writer.releaseApp != nil {
			st.writer.retire = retire
		} else {
			retire()
		}
	}
	return nil
}

// Caddy permits the same hostname on separate listeners. Reserve it across
// listeners and verify that the main config actually imports our snippet.
func (s service) checkHosts(ctx context.Context, st *state) error {
	if st.Config.Admin == "" && len(st.Apps) == 0 && st.Config.CrowdSec == "" {
		return nil
	}
	output, err := s.run(ctx, "caddy", "adapt", "--config", st.CaddyConfig, "--adapter", "caddyfile")
	if err != nil {
		return errors.New("caddy adapt failed")
	}
	var adapted struct {
		Apps struct {
			CrowdSec *crowdSecConfig
			HTTP     struct {
				Servers map[string]struct {
					Routes []struct{ Match []struct{ Host []string } }
				}
			}
		}
	}
	if err := json.Unmarshal(output, &adapted); err != nil {
		return fmt.Errorf("read adapted Caddy config: %w", err)
	}
	if st.Config.CrowdSec != "" {
		if st.Config.crowdSecHandlers() == "" {
			return errors.New("invalid CrowdSec mode")
		}
		if err := adapted.Apps.CrowdSec.validate(st.Config.CrowdSec); err != nil {
			return err
		}
	}
	hosts := map[string]int{}
	for _, server := range adapted.Apps.HTTP.Servers {
		for _, route := range server.Routes {
			for _, matcher := range route.Match {
				for _, host := range matcher.Host {
					hosts[strings.ToLower(strings.TrimSuffix(host, "."))]++
				}
			}
		}
	}
	// With TLS each name has two routes: the app and its HTTP redirect.
	want := 1
	if st.Config.TLS {
		want = 2
	}
	check := func(host string) error {
		switch n := hosts[host]; {
		case n > want:
			return errConflict
		case n < want:
			return fmt.Errorf("hostname %s is missing from adapted Caddy config; check the snippet import", host)
		}
		return nil
	}
	if st.Config.Admin != "" {
		if err := check(st.Config.Admin + "." + st.Config.BaseDomain); err != nil {
			return err
		}
	}
	for _, app := range st.Apps {
		for _, domain := range app.Domains {
			if err := check(domain); err != nil {
				return err
			}
		}
		if err := check(app.Subdomain + "." + st.Config.BaseDomain); err != nil {
			return err
		}
	}
	return nil
}
