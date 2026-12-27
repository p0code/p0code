package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	minPublicPort   = 1024
	maxPublicPorts  = 10
	maxPending      = 20
	maxPortRequests = 50
	portRequestTTL  = 24 * time.Hour
	portsPath       = appPath + "/{name}/ports"
	trustedClient   = "trusted client"
	// Caddy strips X-P0s-* on the panel route, so this name must not start with that.
	portGrantHeader = "P0server-Port-Grant"

	portPending   = "pending"
	portApplied   = "applied"
	portDenied    = "denied"
	portFailed    = "failed"
	portExpired   = "expired"
	portCancelled = "cancelled"
)

var (
	errPortConflict = errors.New("host port unavailable")
	errPortGrant    = errors.New("the port grant is not valid for this token")
	errPortAuth     = errors.New("authentication required")
	errNoRequest    = errors.New("port request not found")
)

// A raw TCP port published on every IPv4 interface. It belongs to the app rather than a revision,
// so deploys and rollbacks keep it and a rollback cannot reopen a closed one.
type publicPort struct {
	Host      int `json:"hostPort"`
	Container int `json:"containerPort"`
}

type portRequest struct {
	ID          string    `json:"id"`
	App         string    `json:"app"`
	Action      string    `json:"action"`
	Host        int       `json:"hostPort"`
	Container   int       `json:"containerPort"`
	Reason      string    `json:"reason"`
	RequestedBy string    `json:"requestedBy"`
	Status      string    `json:"status"`
	DecidedBy   string    `json:"decidedBy,omitempty"`
	Error       string    `json:"error,omitempty"`
	Created     time.Time `json:"createdAt"`
	Expires     time.Time `json:"expiresAt"`
	ReviewURL   string    `json:"reviewUrl,omitempty"` // filled in for answers, never saved
}

type portInput struct {
	Action    string `json:"action"`
	Host      int    `json:"hostPort"`
	Container int    `json:"containerPort"`
	Reason    string `json:"reason"`
}

type publicPortView struct {
	publicPort
	Protocol string `json:"protocol"`
	Address  string `json:"address"`
}

type portsView struct {
	Open     []publicPortView `json:"open"`
	Requests []portRequest    `json:"requests"`
}

func (p *portInput) normalize() error {
	if p.Action != "open" && p.Action != "close" {
		return errors.New("action must be open or close")
	}
	if p.Host < minPublicPort || p.Host > 65535 {
		return fmt.Errorf("hostPort must be between %d and 65535", minPublicPort)
	}
	if p.Container == 0 {
		p.Container = p.Host
	}
	if p.Container < 1 || p.Container > 65535 {
		return errors.New("containerPort must be between 1 and 65535")
	}
	p.Reason = strings.TrimSpace(p.Reason)
	if len(p.Reason) > 300 || strings.IndexFunc(p.Reason, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0 {
		return errors.New("reason must be one line of up to 300 bytes")
	}
	return nil
}

// Ports this server or its tools use, even while the tool is stopped.
func (s service) managementPort(st *state, port int) bool {
	for _, listen := range []string{defaultListen, s.listen, st.Listen} {
		if address, err := netip.ParseAddrPort(listen); err == nil && int(address.Port()) == port {
			return true
		}
	}
	// Caddy's admin API, then Docker's API and swarm.
	if slices.Contains([]int{2019, 2375, 2376, 2377, 7946}, port) {
		return true
	}
	// CrowdSec's local API, request inspection and metrics.
	return st.Config.CrowdSec != "" && slices.Contains([]int{8080, 7422, 6060}, port)
}

func (a app) checkSignInPorts() error {
	for _, p := range a.PublicPorts {
		if a.SignInKey != "" && p.Container == a.Current.Port {
			return fmt.Errorf("%w: public port %d would let visitors skip this app's required sign-in", errPortConflict, p.Host)
		}
	}
	return nil
}

// Compares next against every port another app publishes or could publish again on a rollback.
func (st *state) checkPublicPorts(name string, next app) error {
	if err := next.checkSignInPorts(); err != nil {
		return err
	}
	fixed, public := map[int]string{}, map[int]string{}
	for other, a := range st.Apps {
		if other == name {
			continue
		}
		for _, port := range a.fixedPorts() {
			fixed[port] = other
		}
		for _, p := range a.PublicPorts {
			public[p.Host] = other
		}
	}
	for _, port := range next.fixedPorts() {
		if other, ok := public[port]; ok {
			return fmt.Errorf("%w: %d is a public port of app %s", errPortConflict, port, other)
		}
		fixed[port] = name
	}
	for _, p := range next.PublicPorts {
		if other, ok := public[p.Host]; ok {
			return fmt.Errorf("%w: %d is already used by app %s", errPortConflict, p.Host, other)
		}
		if other, ok := fixed[p.Host]; ok {
			return fmt.Errorf("%w: %d is a fixed host port of app %s", errPortConflict, p.Host, other)
		}
		public[p.Host] = name
	}
	return nil
}

// The app after the change, or an error when it is not possible or already done.
func (s service) withPort(st *state, name string, in portInput) (app, error) {
	a, ok := st.Apps[name]
	if !ok {
		return app{}, errMissing
	}
	index := slices.IndexFunc(a.PublicPorts, func(p publicPort) bool { return p.Host == in.Host })
	if in.Action == "close" {
		if index < 0 {
			return app{}, fmt.Errorf("%w: %d is not open for this app", errPortConflict, in.Host)
		}
		a.PublicPorts = slices.Delete(slices.Clone(a.PublicPorts), index, index+1)
		return a, nil
	}
	if index >= 0 {
		return app{}, fmt.Errorf("%w: %d is already open for this app", errPortConflict, in.Host)
	}
	if len(a.PublicPorts) >= maxPublicPorts {
		return app{}, fmt.Errorf("an app can have at most %d public ports", maxPublicPorts)
	}
	if s.managementPort(st, in.Host) {
		return app{}, fmt.Errorf("%w: %d is reserved for managing this server", errPortConflict, in.Host)
	}
	if in.Host >= firstAppPort && in.Host <= lastAppPort {
		return app{}, fmt.Errorf("%w: %d-%d are reserved for app routing", errPortConflict, firstAppPort, lastAppPort)
	}
	a.PublicPorts = append(slices.Clone(a.PublicPorts), publicPort{in.Host, in.Container})
	return a, st.checkPublicPorts(name, a)
}

// Binds without listening, so the check itself never accepts a connection.
var probePort = func(port int) error {
	syscall.ForkLock.RLock()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(fd)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	// Otherwise recently closed connections make a free port look taken.
	if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1); err != nil {
		return err
	}
	return syscall.Bind(fd, &syscall.SockaddrInet4{Port: port})
}

// Recreates the container with the port opened or closed. The caller has claimed the app.
func (s service) changePort(ctx context.Context, st *state, name string, in portInput) error {
	next, err := s.withPort(st, name, in)
	if err != nil {
		return err
	}
	if in.Action == "open" {
		claimed, err := s.docker.claimedPorts(ctx)
		if err != nil {
			return err
		}
		if claimed[in.Host] {
			return fmt.Errorf("%w: another container on this server claims %d", errPortConflict, in.Host)
		}
		if err := probePort(in.Host); err != nil {
			return fmt.Errorf("%w: another program on this server uses %d", errPortConflict, in.Host)
		}
	}
	next.Current.At = time.Now().UTC()
	next.label = in.Action + "-port"
	return s.change(ctx, st, name, "replace", next)
}

func (r portRequest) input() portInput {
	return portInput{Action: r.Action, Host: r.Host, Container: r.Container, Reason: r.Reason}
}

func (r portRequest) current(now time.Time) portRequest {
	if r.Status == portPending && !now.Before(r.Expires) {
		r.Status = portExpired
	}
	return r
}

func (r portRequest) view(st *state, agent bool) portRequest {
	r = r.current(time.Now())
	if base := st.Config.url(st.Config.Admin); base != "" {
		r.ReviewURL = base + "/#/apps/" + r.App + "/ports"
	}
	if agent && r.DecidedBy != "" && r.DecidedBy != trustedClient {
		r.DecidedBy = "administrator" // Tokens need not learn who that is.
	}
	return r
}

// Records a request, or returns the identical one that already waits for a decision.
func (st *state) addPortRequest(name, by string, in portInput) (portRequest, error) {
	now, pending := time.Now().UTC(), 0
	for i := range st.PortRequests {
		r := st.PortRequests[i].current(now)
		st.PortRequests[i] = r
		if r.Status != portPending {
			continue
		}
		pending++
		if r.App == name && r.Action == in.Action && r.Host == in.Host && (in.Action == "close" || r.Container == in.Container) {
			return r, nil
		}
	}
	if pending >= maxPending {
		return portRequest{}, errors.New("too many port requests are waiting for review; decide them in the panel first")
	}
	r := portRequest{ID: secret()[:16], App: name, Action: in.Action, Host: in.Host, Container: in.Container, Reason: in.Reason, RequestedBy: by, Status: portPending, Created: now, Expires: now.Add(portRequestTTL)}
	st.PortRequests = append(st.PortRequests, r)
	for i := 0; len(st.PortRequests) > maxPortRequests && i < len(st.PortRequests); {
		if st.PortRequests[i].Status == portPending {
			i++
		} else {
			st.PortRequests = slices.Delete(st.PortRequests, i, i+1)
		}
	}
	return r, nil
}

// An app added later under the same name must not inherit an old request.
func (st *state) cancelPortRequests(name string) {
	st.PortRequests = slices.Clone(st.PortRequests)
	for i := range st.PortRequests {
		if r := &st.PortRequests[i]; r.App == name && r.Status == portPending {
			r.Status = portCancelled
		}
	}
}

// Applies a pending request and saves how it ended. The caller has claimed the app and saved r.
func (s service) runPortRequest(ctx context.Context, st *state, r portRequest, by string) (portRequest, error) {
	r.Status, r.DecidedBy = portApplied, by
	err := s.changePort(ctx, st, r.App, r.input())
	if err != nil {
		r.Status, r.Error = portFailed, err.Error()
	}
	if saveErr := s.savePortRequest(st, r); saveErr != nil {
		err = errors.Join(err, saveErr)
	}
	return r, err
}

// A failed change can leave st out of date, so the result goes into freshly read state.
func (s service) savePortRequest(st *state, r portRequest) error {
	if st.writer != nil && st.writer.unlock == nil {
		return errors.New("could not lock state to record the port request")
	}
	fresh, err := s.store.read()
	if err != nil {
		return err
	}
	for i := range fresh.PortRequests {
		if fresh.PortRequests[i].ID == r.ID {
			fresh.PortRequests[i] = r
		}
	}
	return s.store.save(&fresh)
}

func (s service) decidePortRequest(ctx context.Context, st *state, id, by string, approve bool) (portRequest, error) {
	index := slices.IndexFunc(st.PortRequests, func(r portRequest) bool { return r.ID == id })
	if index < 0 {
		return portRequest{}, errNoRequest
	}
	r := st.PortRequests[index].current(time.Now())
	if r.Status != portPending {
		return r, fmt.Errorf("this request is already %s", r.Status)
	}
	// Also keeps a denial from racing an approval that is being applied.
	if err := st.claimApp(r.App); err != nil {
		return r, err
	}
	if !approve {
		r.Status, r.DecidedBy = portDenied, by
		return r, s.savePortRequest(st, r)
	}
	return s.runPortRequest(ctx, st, r, by)
}

func (st *state) portsView(name string, agent bool) (portsView, error) {
	a, ok := st.Apps[name]
	if !ok {
		return portsView{}, errMissing
	}
	v := portsView{Open: []publicPortView{}, Requests: []portRequest{}}
	for _, p := range a.PublicPorts {
		v.Open = append(v.Open, publicPortView{p, "tcp", fmt.Sprintf("%s.%s:%d", a.Subdomain, st.Config.BaseDomain, p.Host)})
	}
	for _, r := range slices.Backward(st.PortRequests) {
		if r.App == name {
			v.Requests = append(v.Requests, r.view(st, agent))
		}
	}
	return v, nil
}

func (st *state) portRequestView(name, id string) (portRequest, error) {
	for _, r := range st.PortRequests {
		if r.App == name && r.ID == id {
			return r.view(st, true), nil
		}
	}
	return portRequest{}, errNoRequest
}

// The API token a request carries. MCP client tokens count only when mcpToken is set.
func (st *state) bearer(header http.Header, mcpToken bool) *credential {
	token, ok := strings.CutPrefix(header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		return nil
	}
	hash := digest(token)
	for i := range st.Tokens {
		c := &st.Tokens[i]
		if c.Session || !c.Expires.IsZero() && !time.Now().Before(c.Expires) {
			continue
		}
		if matches(c.Hash, hash) || mcpToken && matches(c.Hash, mcpHashPrefix+hash) {
			return c
		}
	}
	return nil
}

func (c credential) requester() string {
	if c.Label == "" {
		return "token " + c.ID
	}
	return fmt.Sprintf("%s (token %s)", c.Label, c.ID)
}

// Asks for a change. It is applied at once only with a grant that an administrator gave this very
// token; nothing the caller says about its own permissions counts.
func (s service) requestPort(ctx context.Context, name string, in portInput, header http.Header, fromMCP bool) (portRequest, error) {
	if err := in.normalize(); err != nil {
		return portRequest{}, err
	}
	var result portRequest
	err := s.store.access(func(st *state) error {
		c := st.bearer(header, fromMCP)
		if c == nil {
			return errPortAuth
		}
		trusted := false
		if grants := header.Values(portGrantHeader); !fromMCP && len(grants) > 0 {
			if len(grants) != 1 || c.PortGrantHash == "" || !matches(c.PortGrantHash, digest(grants[0])) {
				return errPortGrant
			}
			trusted = true
		}
		if _, err := s.withPort(st, name, in); err != nil {
			return err
		}
		if trusted {
			if err := st.claimApp(name); err != nil {
				return err
			}
		}
		r, err := st.addPortRequest(name, c.requester(), in)
		if err != nil {
			return err
		}
		if err := s.store.save(st); err != nil {
			return err
		}
		if trusted {
			r, err = s.runPortRequest(ctx, st, r, trustedClient)
		}
		result = r.view(st, true)
		return err
	})
	return result, err
}

func portError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errPortAuth):
		apiError(w, 401, "failed", err)
	case errors.Is(err, errPortGrant):
		apiError(w, 403, "failed", err)
	case errors.Is(err, errMissing), errors.Is(err, errNoRequest):
		apiError(w, 404, "not-found", err)
	case errors.Is(err, errPortConflict):
		apiError(w, 409, "invalid", err)
	default:
		apiError(w, 400, "failed", err)
	}
}

func (s service) registerPorts(mux *http.ServeMux) {
	read := func(route string, view func(*state, *http.Request) (any, error)) {
		mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
			st, err := s.store.read()
			if err != nil {
				apiError(w, 500, "failed", errors.New("could not read state"))
				return
			}
			if st.bearer(r.Header, false) == nil {
				portError(w, errPortAuth)
				return
			}
			value, err := view(&st, r)
			if err != nil {
				portError(w, err)
				return
			}
			respond(w, 200, value)
		})
	}
	read("GET "+portsPath, func(st *state, r *http.Request) (any, error) { return st.portsView(r.PathValue("name"), true) })
	read("GET "+portsPath+"/{id}", func(st *state, r *http.Request) (any, error) {
		return st.portRequestView(r.PathValue("name"), r.PathValue("id"))
	})
	mux.HandleFunc("POST "+portsPath, func(w http.ResponseWriter, r *http.Request) {
		// Anonymous callers must not queue for the state lock.
		st, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", errors.New("could not read state"))
			return
		}
		if st.bearer(r.Header, false) == nil {
			portError(w, errPortAuth)
			return
		}
		var in portInput
		if err := decode(w, r, &in); err != nil {
			portError(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		result, err := s.requestPort(ctx, r.PathValue("name"), in, r.Header, false)
		switch {
		case err != nil:
			portError(w, err)
		case result.Status == portPending:
			respond(w, 202, result)
		default:
			respond(w, 200, result)
		}
	})
	s.registerPortPanel(mux)
}

// Checks again under the state lock that a signed-in person sent the request, and names them.
func (st *state) reviewer(r *http.Request) (string, error) {
	valid, browser := authorized(r, st)
	session := st.session(r)
	if !valid || !browser || session == nil || !exactOrigin(r, st.Config) {
		return "", errors.New("sign in again")
	}
	switch {
	case session.Username != "":
		return session.Username, nil
	case session.Email != "":
		return session.Email, nil
	}
	return "pair code", nil
}

type portGrantView struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Trusted bool   `json:"trusted"`
}

// Decisions live on portal routes only, which refuse every bearer token.
func (s service) registerPortPanel(mux *http.ServeMux) {
	s.portalRoute(mux, "GET /api/portal/port-requests", func(_ context.Context, _ http.ResponseWriter, _ *http.Request, st state) (any, error) {
		pending := []portRequest{}
		for _, r := range st.PortRequests {
			if r = r.view(&st, false); r.Status == portPending {
				pending = append(pending, r)
			}
		}
		return pending, nil
	})
	s.portalRoute(mux, "POST /api/portal/port-requests/{id}", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			Decision string `json:"decision"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Decision != "approve" && body.Decision != "deny" {
			return nil, errors.New("decision must be approve or deny")
		}
		var result portRequest
		err := s.store.access(func(st *state) error {
			who, err := st.reviewer(r)
			if err != nil {
				return err
			}
			result, err = s.decidePortRequest(ctx, st, r.PathValue("id"), who, body.Decision == "approve")
			return err
		})
		return result, err
	})
	s.portalRoute(mux, "GET /api/portal/apps/{name}/ports", func(_ context.Context, _ http.ResponseWriter, r *http.Request, st state) (any, error) {
		return st.portsView(r.PathValue("name"), false)
	})
	s.portalRoute(mux, "POST /api/portal/apps/{name}/ports", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var in portInput
		if err := decode(w, r, &in); err != nil {
			return nil, err
		}
		if err := in.normalize(); err != nil {
			return nil, err
		}
		name := r.PathValue("name")
		err := s.store.access(func(st *state) error {
			if _, err := st.reviewer(r); err != nil {
				return err
			}
			if _, ok := st.Apps[name]; !ok {
				return errMissing
			}
			if err := st.claimApp(name); err != nil {
				return err
			}
			return s.changePort(ctx, st, name, in)
		})
		return okBody{err == nil}, err
	})
	s.portalRoute(mux, "GET /api/portal/port-grants", func(_ context.Context, _ http.ResponseWriter, _ *http.Request, st state) (any, error) {
		tokens := []portGrantView{}
		for _, c := range st.Tokens {
			if c.mayHoldPortGrant() {
				tokens = append(tokens, portGrantView{c.ID, c.Label, c.PortGrantHash != ""})
			}
		}
		return tokens, nil
	})
	s.portalRoute(mux, "POST /api/portal/port-grants", func(_ context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			ID      string `json:"id"`
			Trusted *bool  `json:"trusted"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Trusted == nil {
			return nil, errors.New("trusted is required")
		}
		var result struct {
			portGrantView
			Grant string `json:"grant,omitempty"`
		}
		err := s.store.access(func(st *state) error {
			if _, err := st.reviewer(r); err != nil {
				return err
			}
			for i := range st.Tokens {
				c := &st.Tokens[i]
				if c.ID != body.ID || !c.mayHoldPortGrant() {
					continue
				}
				c.PortGrantHash = ""
				if *body.Trusted {
					result.Grant = "p0sg_" + secret()
					c.PortGrantHash = digest(result.Grant)
				}
				result.portGrantView = portGrantView{c.ID, c.Label, *body.Trusted}
				return s.store.save(st)
			}
			return errors.New("deploy token not found")
		})
		if err != nil {
			return nil, err
		}
		return result, nil
	})
}

// MCP hands its token to an agent, so those clients always need review.
func (c credential) mayHoldPortGrant() bool {
	return !c.Session && !strings.HasPrefix(c.Hash, mcpHashPrefix) && (c.Expires.IsZero() || time.Now().Before(c.Expires))
}

type mcpPortInput struct {
	Name          string `json:"name" jsonschema:"The app name."`
	Action        string `json:"action" jsonschema:"open or close."`
	HostPort      int    `json:"hostPort" jsonschema:"Public TCP port on the server, such as 1883 for MQTT. 1024-65535, except ports this server reserves."`
	ContainerPort int    `json:"containerPort,omitempty" jsonschema:"TCP port the app listens on inside the container. Defaults to hostPort."`
	Reason        string `json:"reason,omitempty" jsonschema:"One line telling the reviewer why this is needed."`
}

type mcpPortStatusInput struct {
	Name      string `json:"name" jsonschema:"The app name."`
	RequestID string `json:"requestId,omitempty" jsonschema:"Return only this request."`
}

func (s service) portTools(server *mcp.Server) {
	mcp.AddTool(server, &mcp.Tool{
		Name:        "request_public_port",
		Description: "Ask to open or close a raw public TCP port of an app, for protocols other than HTTP such as MQTT. Changes nothing by itself: a signed-in person must approve it at reviewUrl. Give them that link, then check public_port_status. An open port bypasses HTTPS, the WAF and sign-in. Applying it restarts the app.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in mcpPortInput) (*mcp.CallToolResult, portRequest, error) {
		if req.Extra == nil {
			return nil, portRequest{}, errPortAuth
		}
		r, err := s.requestPort(ctx, in.Name, portInput{in.Action, in.HostPort, in.ContainerPort, in.Reason}, req.Extra.Header, true)
		return nil, r, err
	})
	mcp.AddTool(server, &mcp.Tool{
		Name:        "public_port_status",
		Description: "List an app's open public TCP ports and its port requests, newest first. A request is pending, applied, denied, failed, expired or cancelled.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(_ context.Context, _ *mcp.CallToolRequest, in mcpPortStatusInput) (*mcp.CallToolResult, portsView, error) {
		st, err := s.store.read()
		if err != nil {
			return nil, portsView{}, err
		}
		v, err := st.portsView(in.Name, true)
		if err == nil && in.RequestID != "" {
			v.Requests = slices.DeleteFunc(v.Requests, func(r portRequest) bool { return r.ID != in.RequestID })
			if len(v.Requests) == 0 {
				err = errNoRequest
			}
		}
		return nil, v, err
	})
}
