package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// mcpPath is the streamable HTTP endpoint. It is authenticated with the same deploy API tokens
// as /api/deploy/docker/apps: browser session cookies are not accepted here, so a copied tool
// configuration cannot inherit someone's panel login.
const mcpPath = "/mcp"

// loopbackMcpURL points a client at this machine, never at 0.0.0.0 or an empty host.
func loopbackMcpURL(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return "http://" + listen + mcpPath
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + mcpPath
}

func (s service) registerMcp(mux *http.ServeMux) {
	server := s.mcpServer()
	handler := mcp.NewStreamableHTTPHandler(
		func(*http.Request) *mcp.Server { return server },
		// Caddy forwards the public Host over loopback, which the SDK's rebinding check refuses.
		// Every request needs a bearer token, so a rebound page gains nothing.
		&mcp.StreamableHTTPOptions{Stateless: true, DisableLocalhostProtection: true},
	)
	mux.HandleFunc(mcpPath, func(w http.ResponseWriter, r *http.Request) {
		// A tool call can pull an image for minutes; cap the body, not the work.
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		st, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", errors.New("could not read state"))
			return
		}
		if !mcpTokenAllowed(r, &st) {
			apiError(w, 401, "failed", errors.New("authentication required"))
			return
		}
		if r.Method == http.MethodGet {
			// Stateless mode streams no server notifications.
			apiError(w, http.StatusMethodNotAllowed, "failed", errors.New("use POST"))
			return
		}
		handler.ServeHTTP(w, r)
	})
}

// mcpTokenAllowed is the bearer-token half of authorized(): same hashes and expiry, no cookie.
func mcpTokenAllowed(r *http.Request, st *state) bool {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		return false
	}
	hash := digest(token)
	valid := false
	for _, c := range st.Tokens {
		if !c.Session && (matches(c.Hash, hash) || matches(c.Hash, mcpHashPrefix+hash)) && (c.Expires.IsZero() || time.Now().Before(c.Expires)) {
			valid = true
		}
	}
	return valid
}

// mcpAccess checks the caller's token again under the lock: a deploy can hold it for minutes, and
// a token revoked meanwhile must not have its queued change applied.
func (s service) mcpAccess(req *mcp.CallToolRequest, fn func(*state) error) error {
	return s.store.access(func(st *state) error {
		if req.Extra == nil || st.bearer(req.Extra.Header, true) == nil {
			return errors.New("authentication required")
		}
		return fn(st)
	})
}

type mcpAppAction string

type mcpDeployInput struct {
	Name          string            `json:"name" jsonschema:"App name: lowercase letters, digits and dashes."`
	Image         string            `json:"image" jsonschema:"Image reference such as nginx:1.27 or ghcr.io/org/app:tag."`
	Port          *int              `json:"port,omitempty" jsonschema:"Port the app listens on inside the container; omit to use the image's first EXPOSE."`
	HostPort      *int              `json:"hostPort,omitempty" jsonschema:"Loopback port to publish; omit to let Docker choose."`
	Env           map[string]string `json:"env,omitempty" jsonschema:"Runtime environment variables."`
	Subdomain     *string           `json:"subdomain,omitempty" jsonschema:"Subdomain such as web or api.shop; defaults to the app name."`
	Storage       []string          `json:"storage,omitempty" jsonschema:"Persistent container folders such as /data. Replaces the whole list. Omit to keep current folders. To preserve files already in an existing app, use add_app_storage before deploying."`
	Database      *string           `json:"database,omitempty" jsonschema:"Name of a database from list_databases whose approvedApps contains this app. Its URL is injected as DATABASE_URL. Omit to keep the current link; an empty string removes it."`
	RequireSignIn *bool             `json:"requireSignIn,omitempty" jsonschema:"Require the server's sign-in for visitors."`
}

type mcpAppInput struct {
	Name string `json:"name" jsonschema:"The app name."`
}

type mcpLogsInput struct {
	Name  string `json:"name" jsonschema:"The app name."`
	Lines *int   `json:"lines,omitempty" jsonschema:"Newest lines to return, 1-2000. Default 200."`
}

type mcpActionInput struct {
	Name   string       `json:"name" jsonschema:"The app name."`
	Action mcpAppAction `json:"action" jsonschema:"redeploy, rollback, start, stop or remove."`
}

type mcpDatabaseInput struct {
	Name     string `json:"name" jsonschema:"The app name."`
	Database string `json:"database" jsonschema:"Database name from list_databases, or an empty string to unlink."`
}

type mcpStorageInput struct {
	Name string `json:"name" jsonschema:"The existing app name."`
	Path string `json:"path" jsonschema:"Absolute folder inside the container, such as /data."`
}

type mcpRemoved struct {
	Removed bool `json:"removed"`
}

// mcpServer advertises the same operations as the HTTP API. Every tool reads or changes state
// through the service's existing handlers, never a second copy of the deploy logic.
func (s service) mcpServer() *mcp.Server {
	server := mcp.NewServer(&mcp.Implementation{
		Name:        "p0server",
		Title:       "p0server deploys",
		Description: "Deploy and operate Docker apps on this p0server instance.",
		Version:     "1.0.0",
	}, nil)

	mcp.AddTool(server, &mcp.Tool{
		Name:        "list_apps",
		Description: "List the apps p0server manages with their state, address and whether the Docker engine answers.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, appListView, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		var value appListView
		err := s.store.snapshot(func(st *state) error {
			list, err := s.appList(ctx, st)
			if err != nil {
				return err
			}
			value = list
			return nil
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "deploy_app",
		Description: "Create or replace an app from an image and start it, then return the app. The app keeps its address across deploys.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, input mcpDeployInput) (*mcp.CallToolResult, appView, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		var value appView
		err := s.mcpAccess(req, func(st *state) error {
			if err := s.deploy(ctx, st, deployInput{
				Name:          input.Name,
				Source:        source{Kind: "image", Image: input.Image},
				Port:          input.Port,
				HostPort:      input.HostPort,
				Env:           input.Env,
				Subdomain:     input.Subdomain,
				Storage:       input.Storage,
				Database:      input.Database,
				RequireSignIn: input.RequireSignIn,
			}); err != nil {
				return err
			}
			a := st.Apps[input.Name]
			c, _ := s.docker.inspect(ctx, input.Name, a.ID)
			value = view(st, input.Name, a, c)
			return nil
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "app_status",
		Description: "Inspect one app: state, health, health-check results, resource use, exit code and error.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, input mcpAppInput) (*mcp.CallToolResult, appDetailView, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		var value appDetailView
		err := s.store.snapshot(func(st *state) error {
			detail, err := s.appDetail(ctx, st, input.Name)
			if err != nil {
				return err
			}
			value = detail
			return nil
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "app_logs",
		Description: "Read an app's newest container log lines.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, input mcpLogsInput) (*mcp.CallToolResult, logView, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		lines := 200
		if input.Lines != nil {
			if *input.Lines < 1 || *input.Lines > 2000 {
				return nil, logView{}, errors.New("lines must be between 1 and 2000")
			}
			lines = *input.Lines
		}
		var value logView
		err := s.store.snapshot(func(st *state) error {
			logs, err := s.appLogs(ctx, st, input.Name, lines)
			if err != nil {
				return err
			}
			value = logs
			return nil
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "app_action",
		Description: "Redeploy (pull the same image again), roll back to the previous image, start, stop or remove an app. Remove answers {removed:true}.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, input mcpActionInput) (*mcp.CallToolResult, any, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		switch input.Action {
		case "redeploy", "rollback", "start", "stop", "remove":
		default:
			return nil, nil, errors.New("action must be redeploy, rollback, start, stop or remove")
		}
		var value any
		err := s.mcpAccess(req, func(st *state) error {
			if err := s.action(ctx, st, input.Name, string(input.Action)); err != nil {
				return err
			}
			if input.Action == "remove" {
				value = mcpRemoved{Removed: true}
				return nil
			}
			a := st.Apps[input.Name]
			c, _ := s.docker.inspect(ctx, input.Name, a.ID)
			value = view(st, input.Name, a, c)
			return nil
		})
		return nil, value, err
	})

	s.domainTools(server)
	mcp.AddTool(server, &mcp.Tool{
		Name:        "add_app_storage",
		Description: "Before redeploying, copy one existing folder to persistent storage. Recreates and starts the app, briefly interrupting service. Keeps other persistent folders but discards files elsewhere in the container. An already mounted path is a no-op. Returns the app and its storage paths.",
		Annotations: &mcp.ToolAnnotations{IdempotentHint: true},
	}, func(ctx context.Context, req *mcp.CallToolRequest, input mcpStorageInput) (*mcp.CallToolResult, appView, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		var value appView
		err := s.mcpAccess(req, func(st *state) error {
			var err error
			value, err = s.addAppStorage(ctx, st, input.Name, input.Path)
			return err
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "list_databases",
		Description: "List databases apps can use, their state, and which apps are approved and linked. Never returns connection details. Only an administrator can add databases or approve apps, in the p0server panel.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, databaseListView, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		var value databaseListView
		err := s.store.snapshot(func(st *state) error {
			value = s.databaseList(ctx, st)
			return nil
		})
		return nil, value, err
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "link_database",
		Description: "Link an existing app to a database it is approved for, or unlink it. Recreates the app's container; a linked app reads the connection URL from DATABASE_URL. Unlinking keeps the data.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, input mcpDatabaseInput) (*mcp.CallToolResult, appView, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		var value appView
		err := s.mcpAccess(req, func(st *state) error {
			if err := s.setDatabase(ctx, st, input.Name, input.Database); err != nil {
				return err
			}
			a := st.Apps[input.Name]
			c, _ := s.docker.inspect(ctx, input.Name, a.ID)
			value = view(st, input.Name, a, c)
			return nil
		})
		return nil, value, err
	})

	s.trafficTools(server)
	s.portTools(server)
	return server
}
