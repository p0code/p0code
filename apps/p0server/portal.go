package main

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Endpoints for the web portal only. Bearer tokens (agents) are refused here.
// That is not a limit on them: whoever can deploy an image can run code with an
// app's environment, so a deploy token is as privileged as an administrator.
func (s service) portalRoute(mux *http.ServeMux, route string, handle func(context.Context, http.ResponseWriter, *http.Request, state) (any, error)) {
	mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
		// Reads do not take the deployment lock, so the panel stays live during a deploy.
		st, err := s.store.read()
		if err != nil {
			apiError(w, 500, "failed", errors.New("could not read state"))
			return
		}
		valid, browser := authorized(r, &st)
		if !valid || !browser {
			apiError(w, 401, "failed", errors.New("portal sign-in required"))
			return
		}
		if r.Method != http.MethodGet && !exactOrigin(r, st.Config) {
			apiError(w, 403, "failed", errors.New("invalid origin"))
			return
		}
		duration := 30 * time.Second
		if r.Method != http.MethodGet {
			duration = 5 * time.Minute
		}
		ctx, cancel := context.WithTimeout(r.Context(), duration)
		defer cancel()
		value, err := handle(ctx, w, r, st)
		switch {
		case err == nil:
			respond(w, 200, value)
		case errors.Is(err, errMissing), errors.Is(err, errNoContainer), errors.Is(err, errNoDatabase):
			apiError(w, 404, "not-found", err)
		default:
			apiError(w, 400, "failed", err)
		}
	})
}

type envBody struct {
	Env map[string]string `json:"env"`
}

type storageBody struct {
	Storage []string `json:"storage"`
}

type storageView struct {
	Path   string `json:"path"`
	Volume string `json:"volume"`
}

type okBody struct {
	OK bool `json:"ok"`
}

func (s service) registerPortal(mux *http.ServeMux) {
	s.registerMcpTokens(mux)
	s.registerTraffic(mux)
	assets, err := fs.Sub(web, "web/dist")
	if err != nil {
		panic(err)
	}
	files := http.FileServerFS(assets)
	mux.Handle("GET /assets/", files)
	index := func(w http.ResponseWriter, _ *http.Request) {
		data, err := fs.ReadFile(assets, "index.html")
		if err != nil {
			http.Error(w, "The portal was not built into this binary. Use scripts/build.sh.", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(data)
	}
	mux.HandleFunc("GET /{$}", index)
	mux.HandleFunc("GET /login", index)

	// What the sign-in page may offer. Reveals only the provider type.
	mux.HandleFunc("GET /api/auth/methods", func(w http.ResponseWriter, r *http.Request) {
		st, err := s.store.read()
		oauth := ""
		if err == nil && st.adminSignInReady() && "https://"+r.Host == st.Config.url(st.Config.Admin) {
			oauth = st.Provider.Type
		}
		respond(w, 200, map[string]string{"oauth": oauth})
	})

	s.portalRoute(mux, "GET /api/portal/session", func(_ context.Context, _ http.ResponseWriter, r *http.Request, st state) (any, error) {
		who := "pair code"
		if cookie, err := r.Cookie(cookieName); err == nil {
			hash := digest(cookie.Value)
			for _, c := range st.Tokens {
				if c.Session && matches(c.Hash, hash) && c.Email+c.Username != "" {
					who = c.Username
					if who == "" {
						who = c.Email
					}
				}
			}
		}
		mcpURL := ""
		if st.Config.Admin != "" {
			mcpURL = st.Config.url(st.Config.Admin) + mcpPath
		} else if s.listen != "" {
			mcpURL = loopbackMcpURL(s.listen)
		}
		return map[string]any{"who": who, "baseDomain": st.Config.BaseDomain, "signInReady": st.signInReady(), "mcpUrl": mcpURL}, nil
	})
	// Keep only one outstanding deployment link per signed-in admin session.
	s.portalRoute(mux, "POST /api/portal/deploy-pair", func(_ context.Context, _ http.ResponseWriter, r *http.Request, _ state) (any, error) {
		cookie, err := r.Cookie(cookieName)
		if err != nil {
			return nil, errors.New("sign in again")
		}
		code := newCode()
		expires := time.Now().UTC().Add(10 * time.Minute)
		var link string
		err = s.store.access(func(st *state) error {
			if ok, browser := authorized(r, st); !ok || !browser || !exactOrigin(r, st.Config) {
				return errors.New("sign in again")
			}
			for i := range st.Tokens {
				session := &st.Tokens[i]
				if !session.Session || !matches(session.Hash, digest(cookie.Value)) {
					continue
				}
				if !session.Expires.IsZero() && session.Expires.Before(expires) {
					expires = session.Expires
				}
				session.DeployPairHash = digest(strings.ReplaceAll(code, "-", ""))
				session.DeployPairExpires = expires
				link = st.Config.url(st.Config.Admin) + "/#pair=" + code
				return s.store.save(st)
			}
			return errors.New("sign in again")
		})
		if err != nil {
			return nil, err
		}
		return map[string]string{"link": link, "expires": expires.Format(time.RFC3339Nano)}, nil
	})
	s.portalRoute(mux, "POST /api/portal/logout", func(_ context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		cookie, err := r.Cookie(cookieName)
		if err != nil {
			return nil, err
		}
		hash := digest(cookie.Value)
		if err := s.store.access(func(st *state) error {
			st.Tokens = slices.DeleteFunc(st.Tokens, func(c credential) bool { return matches(c.Hash, hash) })
			return s.store.save(st)
		}); err != nil {
			return nil, errors.New("could not sign out")
		}
		portalCookie(w, "", time.Unix(1, 0))
		return okBody{true}, nil
	})

	s.portalRoute(mux, "GET /api/portal/system", func(_ context.Context, _ http.ResponseWriter, r *http.Request, _ state) (any, error) {
		window := time.Hour
		if r.URL.Query().Get("range") == "24h" {
			window = 24 * time.Hour
		}
		return s.metrics.view(window), nil
	})
	s.portalRoute(mux, "GET /api/portal/sites", func(ctx context.Context, _ http.ResponseWriter, _ *http.Request, st state) (any, error) {
		return s.sites(ctx, st)
	})
	s.portalRoute(mux, "GET /api/portal/containers", func(ctx context.Context, _ http.ResponseWriter, _ *http.Request, _ state) (any, error) {
		return s.docker.list(ctx)
	})
	s.portalRoute(mux, "GET /api/portal/containers/{id}/logs", func(ctx context.Context, _ http.ResponseWriter, r *http.Request, st state) (any, error) {
		c, err := s.docker.find(ctx, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		lines := 300
		if n, err := strconv.Atoi(r.URL.Query().Get("lines")); err == nil && n > 0 && n <= 2000 {
			lines = n
		}
		return st.redactLogs(s.docker.logs(ctx, c.ID, lines))
	})
	s.portalRoute(mux, "POST /api/portal/containers/{id}/actions", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			Action string `json:"action"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if !slices.Contains([]string{"start", "stop", "restart"}, body.Action) {
			return nil, errors.New("invalid action")
		}
		c, err := s.docker.find(ctx, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		// An app's routes follow its container, so it is controlled as an app.
		if c.Config.Labels[labelPrefix+"app"] != "" {
			return nil, errors.New("this container belongs to an app; control it from Apps")
		}
		if err := s.docker.mutate(ctx, body.Action, c.ID); err != nil {
			return nil, err
		}
		return okBody{true}, nil
	})

	s.portalRoute(mux, "GET /api/portal/apps/{name}", func(_ context.Context, _ http.ResponseWriter, r *http.Request, st state) (any, error) {
		a, ok := st.Apps[r.PathValue("name")]
		if !ok {
			return nil, errMissing
		}
		history := slices.Clone(a.History)
		slices.Reverse(history)
		env := a.Current.Env
		if env == nil {
			env = map[string]string{}
		}
		if history == nil {
			history = []event{}
		}
		storage := []storageView{}
		for _, p := range a.Storage {
			storage = append(storage, storageView{p, volumeName(s.store.dir, r.PathValue("name"), p)})
		}
		return map[string]any{"env": env, "history": history, "storage": storage, "database": a.Database}, nil
	})
	s.portalRoute(mux, "POST /api/portal/apps/{name}/env", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body envBody
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Env == nil {
			return nil, errors.New("env is required")
		}
		err := s.adminAccess(r, func(st *state) error { return s.setEnv(ctx, st, r.PathValue("name"), body.Env) })
		return okBody{err == nil}, err
	})
	s.portalRoute(mux, "POST /api/portal/apps/{name}/storage", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body storageBody
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		if body.Storage == nil {
			return nil, errors.New("storage is required")
		}
		err := s.adminAccess(r, func(st *state) error { return s.setStorage(ctx, st, r.PathValue("name"), body.Storage) })
		return okBody{err == nil}, err
	})
}
