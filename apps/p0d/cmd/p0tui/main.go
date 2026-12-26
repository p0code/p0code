// p0tui is a terminal client for p0code. It talks to a p0d (or legacy) backend.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"sync"
	"time"

	"p0d/internal/rpcclient"
	"p0d/internal/tui"
)

var version = "dev"

const usage = `usage:
  p0tui [--continue] [--thread <id>]   open the terminal client
  p0tui login <pairing-link>           sign in to another machine with a link from "p0 pair --show-token" or Settings → Sharing & access
  p0tui logout                         forget saved sign-ins, other machines included
  p0tui version

On the machine running p0code, p0tui signs in by itself.
P0_URL and P0_TOKEN override the saved sign-in.
`

func main() {
	args := os.Args[1:]
	var err error
	switch {
	case len(args) > 0 && args[0] == "login":
		err = login(args[1:])
	case len(args) > 0 && args[0] == "logout":
		err = rpcclient.DeleteCredentials()
		if err == nil {
			fmt.Println("Signed out.")
		}
	case len(args) > 0 && (args[0] == "version" || args[0] == "--version"):
		fmt.Println(version)
	case len(args) > 0 && (args[0] == "help" || args[0] == "--help" || args[0] == "-h"):
		fmt.Print(usage)
	default:
		err = open(args)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "p0tui:", tui.Visible(err.Error()))
		os.Exit(1)
	}
}

func login(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: p0tui login <pairing-link>")
	}
	origin, token, err := rpcclient.ParsePairingURL(args[0])
	if err != nil {
		return err
	}
	label := clientLabel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	waiting := false
	for {
		creds, err := rpcclient.ExchangePairingToken(ctx, origin, token, label)
		if errors.Is(err, rpcclient.ErrApprovalPending) {
			if !waiting {
				fmt.Println("Approve this device on the host to finish signing in…")
				waiting = true
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
			continue
		}
		if err != nil {
			return err
		}
		// Without it the token would go to whatever machine has this address later.
		if creds.EnvironmentID, err = rpcclient.EnvironmentID(ctx, origin); err != nil {
			return err
		}
		if err := rpcclient.SaveCredentials(creds); err != nil {
			return err
		}
		fmt.Printf("Signed in to %s.\n", origin)
		return nil
	}
}

func clientLabel() string {
	host, _ := os.Hostname()
	if host == "" {
		return "p0tui"
	}
	return "p0tui on " + host
}

func open(args []string) error {
	fs := flag.NewFlagSet("p0tui", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(os.Stderr, usage) }
	cont := fs.Bool("continue", false, "open the newest thread of this directory's project")
	fs.BoolVar(cont, "c", false, "shorthand for --continue")
	thread := fs.String("thread", "", "open this thread")
	if err := fs.Parse(args); err != nil {
		return err
	}
	opts := tui.Options{URL: os.Getenv("P0_URL"), Token: os.Getenv("P0_TOKEN"), ThreadID: *thread, Continue: *cont}
	opts.Cwd, _ = os.Getwd()
	if (opts.URL == "") != (opts.Token == "") {
		return errors.New("set both P0_URL and P0_TOKEN, or neither")
	}
	if opts.URL == "" {
		creds, err := rpcclient.LoadCredentials()
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if creds != nil && creds.Expired(time.Now()) {
			if !creds.Local {
				return errors.New("your sign-in has expired. Run \"p0tui login <link>\" to sign in again")
			}
			creds = nil // signInLocally signs in again with this machine's install
		}
		if creds != nil && !creds.Local {
			opts.URL, opts.Token, opts.EnvironmentID = creds.URL, creds.Token, creds.EnvironmentID
		} else if err := signInLocally(&opts, creds); err != nil {
			return err
		}
	}
	err := tui.Run(opts)
	if errors.Is(err, tui.ErrSignedOut) {
		return errors.New("signed out. Run \"p0tui login <link>\" to sign in again")
	}
	return err
}

// signInLocally connects to the p0code running on this machine, reusing a saved local
// session when there is one.
func signInLocally(opts *tui.Options, saved *rpcclient.Credentials) error {
	host, err := rpcclient.FindLocalHost()
	if errors.Is(err, rpcclient.ErrNoLocalHost) {
		return errors.New("not signed in. Run p0tui on the machine running p0code, or \"p0tui login <link>\" with a link from \"p0 pair --show-token\"")
	}
	if err != nil {
		return err
	}
	token := ""
	if saved != nil {
		token = saved.Token
	}
	// resolve finds a backend that serves the TUI, signing in again when the server
	// rejects the saved session.
	// An environment switch can leave the old connection resolving while the new one starts.
	var mu sync.Mutex
	resolve := func(ctx context.Context, signIn bool) (string, string, error) {
		mu.Lock()
		defer mu.Unlock()
		for {
			running := host.Running()
			if len(running) == 0 {
				return "", "", rpcclient.ErrLocalHostDown
			}
			if token == "" || signIn {
				creds, err := host.SignIn(ctx, running[0], clientLabel())
				if err != nil {
					return "", "", err
				}
				creds.URL = ""
				if err := rpcclient.SaveCredentials(creds); err != nil {
					return "", "", err
				}
				token = creds.Token
			}
			url, err := rpcclient.Pick(ctx, running, token)
			if errors.Is(err, rpcclient.ErrUnauthorized) && !signIn {
				signIn = true
				continue
			}
			return url, token, err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	url, token, err := resolve(ctx, false)
	if errors.Is(err, rpcclient.ErrLocalHostDown) {
		return errors.New("p0code isn't running on this machine. Open it, or use \"p0tui login <link>\" for another machine")
	}
	if err != nil {
		return fmt.Errorf("signing in to the p0code on this machine: %w", err)
	}
	opts.URL, opts.Token = url, token
	opts.Refresh = resolve
	return nil
}
