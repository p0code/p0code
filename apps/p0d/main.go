// p0d is p0code's native backend. See docs/internals/backend-split/PLAN.md.
package main

import (
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"p0d/internal/server"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `usage:
  p0d serve --home <dir> [--host 127.0.0.1] [--port 0] [--ready-file <path>] [--legacy-server <cmd>]
            [--desktop-bootstrap-secret-file <path>] [--exit-with-parent <pid>]
  p0d serve --home <dir> --socket <path> [--ready-file <path>] [--legacy-server <cmd>]
  p0d version
  p0d service install|uninstall|start|stop|status
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "serve":
		err = serve(os.Args[2:])
	case "version", "--version", "-v":
		fmt.Println(version)
	case "service":
		err = service(os.Args[2:])
	case "help", "--help", "-h":
		fmt.Print(usage)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "p0d:", err)
		os.Exit(1)
	}
}

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	home := fs.String("home", "", "data directory the server uses (e.g. ~/.p0code/userdata)")
	host := fs.String("host", "127.0.0.1", "interface to listen on")
	port := fs.Int("port", 0, "port to listen on (0 picks a free one)")
	socket := fs.String("socket", "", "serve on this filesystem socket instead of a port; whoever can open the file is signed in")
	readyFile := fs.String("ready-file", "", "write {pid,port,url} JSON here once listening")
	legacy := fs.String("legacy-server", "", "command that starts the legacy Node server")
	legacyIdle := fs.Duration("legacy-idle-timeout", 5*time.Minute, "stop the legacy server after it is unused this long")
	desktopSecret := fs.String("desktop-bootstrap-secret-file", "", "mode-0600 file with the GUI's base64url desktop secret; enables native desktop sign-in")
	exitWithParent := fs.Int("exit-with-parent", 0, "shut down when this process id no longer exists, so a GUI that crashed leaves no p0d behind")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *home == "" {
		return errors.New("serve needs --home")
	}
	if *socket != "" {
		var conflict string
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "host" || f.Name == "port" {
				conflict = f.Name
			}
		})
		if conflict != "" {
			return fmt.Errorf("--socket replaces --%s; pass one or the other", conflict)
		}
	}
	command, err := splitCommand(*legacy)
	if err != nil {
		return fmt.Errorf("--legacy-server: %w", err)
	}
	// Writing to a stderr whose reader is gone would otherwise kill p0d before it stops the
	// legacy server. Notify, not Ignore: child processes would inherit an ignored signal.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	logger := log.New(os.Stderr, "p0d: ", log.LstdFlags)
	// Only the desktop-spawned child inherits these sockets. Keep the parent
	// copies open for the next lazy sidecar after the current one idles out.
	var desktop []*os.File
	if os.Getenv("P0D_INHERIT_DESKTOP") == "1" {
		os.Unsetenv("P0D_INHERIT_DESKTOP")
		desktop = []*os.File{os.NewFile(3, "desktop-events"), os.NewFile(4, "desktop-commands")}
		for _, f := range desktop {
			info, err := f.Stat()
			if err != nil {
				return fmt.Errorf("desktop channel: %w", err)
			}
			if info.Mode()&(os.ModeSocket|os.ModeNamedPipe) == 0 {
				return errors.New("desktop channel needs inherited pipes")
			}
			defer f.Close()
		}
	}
	s, err := server.Start(server.Config{
		Desktop: desktop,
		Home:    *home, Host: *host, Port: *port, ReadyFile: *readyFile,
		Legacy: command, LegacyIdle: *legacyIdle, Version: version, Logger: logger,
		DesktopSecretFile: *desktopSecret, Socket: *socket,
	})
	if err != nil {
		return err
	}
	logger.Printf("listening on %s", s.Address())
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	if *exitWithParent > 0 {
		go watchParent(*exitWithParent, parentPollInterval, stop)
	}
	<-stop
	logger.Printf("shutting down")
	return s.Close()
}

const parentPollInterval = 2 * time.Second

// watchParent asks p0d to shut down, as a SIGTERM would, once the process that started it is gone.
func watchParent(pid int, every time.Duration, stop chan<- os.Signal) {
	for range time.Tick(every) {
		if processGone(pid) {
			stop <- syscall.SIGTERM
			return
		}
	}
}

// splitCommand splits a command line on whitespace, honoring single and double quotes.
// Inside double quotes only \" and \\ are escapes, so Windows paths stay intact.
func splitCommand(line string) ([]string, error) {
	var (
		args   []string
		cur    strings.Builder
		inWord bool
		quote  rune
	)
	runes := []rune(line)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		switch {
		case quote == '"' && r == '\\' && i+1 < len(runes) && (runes[i+1] == '"' || runes[i+1] == '\\'):
			i++
			cur.WriteRune(runes[i])
		case quote != 0 && r == quote:
			quote = 0
		case quote != 0:
			cur.WriteRune(r)
		case r == '"' || r == '\'':
			quote, inWord = r, true
		case r == ' ' || r == '\t' || r == '\n':
			if inWord {
				args = append(args, cur.String())
				cur.Reset()
				inWord = false
			}
		default:
			cur.WriteRune(r)
			inWord = true
		}
	}
	if quote != 0 {
		return nil, errors.New("unterminated quote")
	}
	if inWord {
		args = append(args, cur.String())
	}
	return args, nil
}

func service(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: p0d service install|uninstall|start|stop|status")
	}
	switch args[0] {
	case "install", "uninstall", "start", "stop", "status":
		return fmt.Errorf("service %s is not implemented yet", args[0])
	}
	return fmt.Errorf("unknown service command %q", args[0])
}
