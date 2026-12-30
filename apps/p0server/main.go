package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"text/tabwriter"
	"time"
)

var version = "dev"

const defaultListen = "127.0.0.1:3780"

const cliHelp = `Usage: p0s [--data-dir PATH] COMMAND

  routes      List saved hostnames or look up one hostname
  serve       Run the deploy service (normally managed by systemd)
  storage     List saved app folders and their Docker volumes
  pair        Print a one-time admin sign-in code (valid for 10 minutes)
  ports       List saved public ports and fixed loopback reservations
  connect     Print a secret connection line to paste into p0code
  apps        List saved deployments without contacting Docker
  token       Create, list or revoke API tokens
  databases   Show saved database links and approvals
  config      Get configuration or set base-domain, tls, admin-subdomain, crowdsec
  history     Show recent changes across deployed apps
  --version   Show the installed version
  builds      List saved project builds and where failures occurred

  env-keys    List or compare saved environment variable names for one or two apps

Run p0s COMMAND --help for options. Run commands as the service user:
  sudo -u p0server p0s pair
On an installed service, sudo p0s connect switches to that user by itself.

State: /var/lib/p0server (override with --data-dir or P0S_DATA_DIR).
Upgrade: rerun install.sh; it backs up existing state before replacing p0s.
Logs: journalctl -u p0server -n 80 --no-pager
`

func sortedNames(apps map[string]app) []string {
	names := make([]string, 0, len(apps))
	for name := range apps {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func main() {
	if err := cli(os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		if errors.Is(err, os.ErrPermission) {
			err = fmt.Errorf("%w; run as the service user: sudo -u p0server p0s <command>", err)
		}
		fmt.Fprintln(os.Stderr, "p0s:", err)
		os.Exit(1)
	}
}

func cli(args []string) error {
	if len(args) == 1 {
		switch args[0] {
		case "apply-update":
			return applyServerUpdate()
		case "finish-update":
			return finishServerUpdate()
		}
	}
	dir := os.Getenv("P0S_DATA_DIR")
	if dir == "" {
		dir = defaultDataDir
	}
	rest := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		if args[i] == "--data-dir" {
			i++
			if i == len(args) {
				return errors.New("--data-dir requires a value")
			}
			dir = args[i]
		} else if value, ok := strings.CutPrefix(args[i], "--data-dir="); ok {
			dir = value
		} else {
			rest = append(rest, args[i])
		}
	}
	if len(rest) == 0 || rest[0] == "--help" || rest[0] == "-h" {
		fmt.Print(cliHelp)
		return nil
	}
	if len(rest) == 1 && (rest[0] == "--version" || rest[0] == "version") {
		fmt.Println("p0s", strings.TrimPrefix(version, "v"))
		return nil
	}
	switch {
	case dir == "":
		return errors.New("data directory cannot be empty")
	case rest[0] == "env-keys":
		return store{dir: dir}.envKeysCLI(rest[1:], os.Stdout)
	}
	if slices.Contains([]string{"serve", "pair", "connect", "apps", "token", "config"}, rest[0]) && !(len(rest) == 2 && (rest[1] == "--help" || rest[1] == "-h")) {
		if err := leaveRootForConnect(rest[0], dir); err != nil {
			return err
		}
		if err := checkDataOwner(dir, os.Geteuid()); err != nil {
			return err
		}
	}
	if rest[0] == "builds" {
		return store{dir: dir}.buildsCLI(rest[1:], os.Stdout)
	}
	s := service{store: store{dir: dir}, docker: docker{run: run, build: runWithInput, copyFolder: copyFolder}, run: run, listen: defaultListen, metrics: &metrics{proc: "/proc"}, builds: newBuilds(), awaitHTTPS: awaitHTTPS, routes: new(sync.Map)}
	switch rest[0] {
	case "routes":
		return s.routesCLI(rest[1:], os.Stdout)
	case "serve":
		return s.serve(rest[1:])
	case "storage":
		return s.storageCLI(rest[1:], os.Stdout)
	case "pair":
		return s.pairCLI(rest[1:])
	case "ports":
		return s.portsCLI(rest[1:], os.Stdout)
	case "connect":
		return s.connectCLI(rest[1:])
	case "apps":
		return s.appsCLI(rest[1:], os.Stdout)
	case "token":
		return s.tokenCLI(rest[1:])
	case "databases":
		return s.databasesCLI(rest[1:], os.Stdout)
	case "config":
		return s.configCLI(rest[1:])
	case "history":
		return s.historyCLI(rest[1:], os.Stdout)
	}
	return fmt.Errorf("unknown command %q; run p0s --help for available commands", rest[0])
}

func checkDataOwner(dir string, uid int) error {
	info, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if int(info.Sys().(*syscall.Stat_t).Uid) != uid {
		return fmt.Errorf("data directory %s belongs to another user; run as its owner (installed service: sudo -u p0server p0s <command>)", dir)
	}
	return nil
}

func (s service) serve(args []string) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	listen := flags.String("listen", defaultListen, "loopback address")
	snippet := flags.String("caddy-snippet", "", "owned snippet path")
	caddyConfig := flags.String("caddy-config", "", "main Caddyfile path")
	if err := flags.Parse(args); err != nil {
		return err
	}
	address, err := netip.ParseAddrPort(*listen)
	if err != nil || !address.Addr().IsLoopback() || address.Port() == 0 || flags.NArg() != 0 {
		return errors.New("serve requires a numeric loopback address and port")
	}
	s.listen = address.String()
	if err := os.MkdirAll(s.store.dir, 0700); err != nil {
		return err
	}
	unlock, err := lockFile(filepath.Join(s.store.dir, "serve.lock"), syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		return fmt.Errorf("lock daemon: %w", err)
	}
	defer unlock()
	err = s.store.access(func(st *state) error {
		// Keep CLI config updates on the same Caddy instance and listener.
		if *snippet != "" {
			p, err := filepath.Abs(*snippet)
			if err != nil {
				return err
			}
			st.Snippet = p
		}
		if *caddyConfig != "" {
			p, err := filepath.Abs(*caddyConfig)
			if err != nil {
				return err
			}
			st.CaddyConfig = p
		}
		if st.Snippet == st.CaddyConfig {
			return errors.New("Caddy snippet and main config must be separate files")
		}
		snippetInfo, err := os.Lstat(st.Snippet)
		if err != nil {
			return err
		}
		configInfo, err := os.Stat(st.CaddyConfig)
		if err != nil {
			return err
		}
		if !snippetInfo.Mode().IsRegular() || os.SameFile(snippetInfo, configInfo) {
			return errors.New("Caddy snippet must be a separate regular file")
		}
		st.Listen = s.listen
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		if err := s.apply(ctx, st); err != nil {
			return err
		}
		if err := s.recoverDeployments(context.Background(), st); err != nil {
			fmt.Fprintln(os.Stderr, "p0s: recover deployments:", err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	stop := make(chan struct{})
	defer close(stop)
	s.traffic = startTraffic(s.listen, s.store.dir)
	defer s.traffic.close()
	go s.reconcile(stop)
	go s.metrics.run()
	server := http.Server{Addr: s.listen, Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 6 * time.Minute, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 64 << 10}
	return server.ListenAndServe()
}

func (s service) reconcile(stop <-chan struct{}) {
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			err := s.store.access(func(st *state) error {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				old, err := os.ReadFile(st.Snippet)
				if err != nil {
					return err
				}
				next := s.snippet(ctx, st, "")
				if bytes.Equal(old, next) {
					return nil
				}
				return s.applySnippet(ctx, st, next)
			})
			if err != nil {
				fmt.Fprintln(os.Stderr, "p0s: reconcile routes:", err)
			}
		}
	}
}

func (s service) pairCLI(args []string) error {
	flags := flag.NewFlagSet("pair", flag.ContinueOnError)
	ttl := flags.Duration("ttl", 10*time.Minute, "code lifetime")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *ttl <= 0 || *ttl > 30*time.Minute || flags.NArg() != 0 {
		return errors.New("usage: p0s pair [--ttl 10m]; TTL must be greater than 0 and at most 30 minutes")
	}
	code := newCode()
	url := ""
	err := s.store.access(func(st *state) error {
		active := st.Codes[:0]
		for _, c := range st.Codes {
			if time.Now().Before(c.Expires) {
				active = append(active, c)
			}
		}
		st.Codes = append(active, credential{Hash: digest(strings.ReplaceAll(code, "-", "")), Expires: time.Now().Add(*ttl)})
		url = st.Config.url(st.Config.Admin)
		return s.store.save(st)
	})
	if err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Admin sign-in code (secret, single use). Expires in", ttl.String()+".")
	fmt.Println(code)
	if url != "" {
		fmt.Println(url + "/login")
		fmt.Fprintln(os.Stderr, "Open this URL and enter the code to sign into the panel.")
	} else {
		fmt.Fprintln(os.Stderr, "No public panel hostname is configured. Set base-domain, tls on, and admin-subdomain first.")
	}
	return nil
}

// Prints one line p0code takes in Settings → Deploy → Your server: the panel address and a new
// API token. Anyone holding it controls this server's Docker, so treat it like a password.
func (s service) connectCLI(args []string) error {
	flags := flag.NewFlagSet("connect", flag.ContinueOnError)
	label := flags.String("label", "p0code", "token label")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || len(*label) > 128 {
		return errors.New("usage: p0s connect [--label LABEL]")
	}
	return s.store.access(func(st *state) error {
		url := st.Config.url(st.Config.Admin)
		if url == "" {
			return errors.New("configure the panel first: p0s config set base-domain apps.example.com; p0s config set tls on; p0s config set admin-subdomain deploy (run each as the service user)")
		}
		c, token := issue(st, *label, false)
		if err := s.store.save(st); err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Paste the following line into p0code: Settings → Deploy → Add → Your server (p0server).")
		fmt.Fprintln(os.Stderr, "Keep it secret: anyone holding this line controls Docker on this server. It is shown only once.")
		fmt.Println(url + "/#token=" + token)
		fmt.Fprintln(os.Stderr, "Token ID:", c.ID, "(revoke with: p0s token revoke "+c.ID+")")
		return nil
	})
}

func (s service) appsCLI(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("p0s apps", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "print a JSON array including full image IDs")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage: p0s apps [--json]\nList saved deployments without checking live container health.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("usage: p0s apps [--json]")
	}
	st, err := s.store.read()
	if err != nil {
		return err
	}
	type deployment struct {
		Name            string    `json:"name"`
		URL             string    `json:"url"`
		Image           string    `json:"image"`
		ImageID         string    `json:"imageId"`
		DeployedAt      time.Time `json:"deployedAt"`
		PreviousImage   string    `json:"previousImage,omitempty"`
		PreviousImageID string    `json:"previousImageId,omitempty"`
	}
	rows := make([]deployment, 0, len(st.Apps))
	for _, name := range sortedNames(st.Apps) {
		a := st.Apps[name]
		row := deployment{
			Name: name, URL: st.Config.url(a.Subdomain),
			Image: a.Current.Image, ImageID: a.Current.ImageID, DeployedAt: a.Current.At,
		}
		if a.Previous != nil {
			row.PreviousImage, row.PreviousImageID = a.Previous.Image, a.Previous.ImageID
		}
		rows = append(rows, row)
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(rows)
	}
	if len(rows) == 0 {
		_, err := fmt.Fprintln(out, "No saved deployments.")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "APP\tURL\tIMAGE\tDEPLOYED\tPREVIOUS IMAGE")
	for _, row := range rows {
		previous := row.PreviousImage
		if previous == "" {
			previous = "-"
		}
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", row.Name, row.URL, row.Image, row.DeployedAt.Format(time.RFC3339), previous)
	}
	return table.Flush()
}

func (s service) tokenCLI(args []string) error {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println("Usage: p0s token create [--label LABEL] | list | revoke ID\nTokens grant control of Docker. Save new tokens securely; only their IDs can be listed later.")
		return nil
	}
	if len(args) == 0 {
		return errors.New("usage: p0s token create [--label LABEL] | list | revoke ID")
	}
	return s.store.access(func(st *state) error {
		switch args[0] {
		case "create":
			flags := flag.NewFlagSet("token create", flag.ContinueOnError)
			label := flags.String("label", "", "token label")
			if err := flags.Parse(args[1:]); err != nil {
				return err
			}
			if flags.NArg() != 0 || len(*label) > 128 {
				break
			}
			c, token := issue(st, *label, false)
			if err := s.store.save(st); err != nil {
				return err
			}
			fmt.Println(token)
			fmt.Fprintln(os.Stderr, "Token ID:", c.ID)
			return nil
		case "list":
			if len(args) != 1 {
				break
			}
			for _, c := range st.Tokens {
				if c.Expires.IsZero() || time.Now().Before(c.Expires) {
					owner := c.Username
					if owner == "" {
						owner = c.Email
					}
					if owner == "" {
						owner = "no known owner"
					}
					fmt.Printf("%s\t%q\t%s\n", c.ID, c.Label, owner)
				}
			}
			return nil
		case "revoke":
			if len(args) != 2 {
				break
			}
			for i, c := range st.Tokens {
				if c.ID == args[1] {
					st.Tokens = append(st.Tokens[:i], st.Tokens[i+1:]...)
					return s.store.save(st)
				}
			}
			return errors.New("token ID not found")
		}
		return errors.New("usage: p0s token create [--label LABEL] | list | revoke ID")
	})
}

func (s service) configCLI(args []string) error {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println(`Usage: p0s config get | set KEY VALUE

  base-domain       e.g. apps.example.com
  tls               on or off
  admin-subdomain   e.g. deploy
  crowdsec          off, ip (IP decisions), or appsec (IP decisions and request inspection)

Set the domain, then tls on, then the admin subdomain. Use an empty admin-subdomain to remove the panel hostname.
Changing hostname or TLS settings ends browser sessions.
CrowdSec requires the Caddy bouncer and applies to every public app and the panel.`)
		return nil
	}
	return s.store.access(func(st *state) error {
		if len(args) == 1 && args[0] == "get" {
			return json.NewEncoder(os.Stdout).Encode(st.Config)
		}
		if len(args) != 3 || args[0] != "set" {
			return errors.New("usage: p0s config get | set KEY VALUE")
		}
		previous := st.Config
		key, value := args[1], args[2]
		switch key {
		case "base-domain":
			if !validDomain(value) {
				return errors.New("invalid base domain")
			}
			for name, a := range st.Apps {
				if host := cnameLabel + "." + value; value != st.Config.BaseDomain && slices.Contains(a.Domains, host) {
					return fmt.Errorf("remove the custom domain %s from %s first: %w", host, name, errReserved)
				}
			}
			st.Config.BaseDomain = value
		case "tls":
			if value != "on" && value != "off" {
				return errors.New("tls must be on or off")
			}
			if value == "off" && st.Config.Admin != "" {
				return errors.New("clear admin-subdomain before disabling TLS")
			}
			st.Config.TLS = value == "on"
		case "crowdsec":
			switch value {
			case "off":
				st.Config.CrowdSec = ""
			case "ip", "appsec":
				st.Config.CrowdSec = value
			default:
				return errors.New("crowdsec must be off, ip or appsec")
			}
		case "admin-subdomain":
			if value != "" {
				if !st.Config.TLS || st.Config.BaseDomain == "" {
					return errors.New("admin-subdomain requires TLS and a base domain")
				}
				if value != st.Config.Admin {
					if err := st.available(value, ""); err != nil {
						return err
					}
				}
			}
			st.Config.Admin = value
		default:
			return fmt.Errorf("unknown config key %q; choose base-domain, tls, admin-subdomain, or crowdsec", key)
		}
		if key != "crowdsec" && previous != st.Config {
			st.AuthEpoch = secret()
			// Session cookies are tied to a hostname, so restoring it would revive them.
			st.Tokens = slices.DeleteFunc(st.Tokens, func(c credential) bool { return c.Session })
		}
		if st.Listen != "" {
			s.listen = st.Listen
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		return s.apply(ctx, st)
	})
}
