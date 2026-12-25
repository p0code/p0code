package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
)

// Only /mcp recognizes this hash format. Even after a binary downgrade, a
// client credential cannot match the plain digest used for deploy API access.
const mcpHashPrefix = "mcp:"

type mcpClient struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

func (s service) registerMcpTokens(mux *http.ServeMux) {
	s.portalRoute(mux, "GET /api/portal/mcp-tokens", func(_ context.Context, w http.ResponseWriter, _ *http.Request, st state) (any, error) {
		w.Header().Set("Cache-Control", "no-store")
		clients := []mcpClient{}
		for _, c := range st.Tokens {
			if strings.HasPrefix(c.Hash, mcpHashPrefix) {
				clients = append(clients, mcpClient{c.ID, c.Label})
			}
		}
		return clients, nil
	})
	s.portalRoute(mux, "POST /api/portal/mcp-tokens", func(_ context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		w.Header().Set("Cache-Control", "no-store")
		var body struct {
			Label string `json:"label"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		label := strings.TrimSpace(body.Label)
		if label == "" || len(label) > 128 || strings.IndexFunc(label, unicode.IsControl) >= 0 {
			return nil, errors.New("Enter a client name of up to 128 bytes.")
		}
		var result struct {
			mcpClient
			Token string `json:"token"`
		}
		err := s.store.access(func(st *state) error {
			if ok, cookie := authorized(r, st); !ok || !cookie || !exactOrigin(r, st.Config) {
				return errors.New("sign in again")
			}
			session := st.session(r)
			if session == nil {
				return errors.New("sign in again")
			}
			c, token := issueFor(st, *session, label)
			st.Tokens[len(st.Tokens)-1].Hash = mcpHashPrefix + c.Hash
			result.mcpClient = mcpClient{c.ID, label}
			result.Token = token
			return s.store.save(st)
		})
		return result, err
	})
	s.portalRoute(mux, "POST /api/portal/mcp-tokens/revoke", func(_ context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var body struct {
			ID string `json:"id"`
		}
		if err := decode(w, r, &body); err != nil {
			return nil, err
		}
		err := s.store.access(func(st *state) error {
			if ok, cookie := authorized(r, st); !ok || !cookie || !exactOrigin(r, st.Config) {
				return errors.New("sign in again")
			}
			for i, c := range st.Tokens {
				if c.ID == body.ID && strings.HasPrefix(c.Hash, mcpHashPrefix) {
					st.Tokens = append(st.Tokens[:i], st.Tokens[i+1:]...)
					return s.store.save(st)
				}
			}
			return errors.New("MCP token not found")
		})
		return okBody{OK: err == nil}, err
	})
}
