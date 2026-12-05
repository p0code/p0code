package auth_test

import (
	"os"
	"regexp"
	"slices"
	"testing"

	"p0d/internal/auth"
)

// The Go list is a copy, so read the one it copies.
func TestAdministrativeScopesMatchContracts(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/contracts/src/auth.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(raw)
	values := map[string]string{}
	for _, m := range regexp.MustCompile(`export const (Auth\w+Scope) = "([^"]+)"`).FindAllStringSubmatch(source, -1) {
		values[m[1]] = m[2]
	}
	var want []string
	for _, list := range []string{"AuthStandardClientScopes", "AuthAdministrativeClientScopes"} {
		body := regexp.MustCompile(`export const ` + list + ` = \[([^\]]*)\]`).FindStringSubmatch(source)
		if body == nil {
			t.Fatalf("%s not found in contracts", list)
		}
		for _, name := range regexp.MustCompile(`Auth\w+Scope\b`).FindAllString(body[1], -1) {
			want = append(want, values[name])
		}
	}
	got := slices.Clone(auth.AdministrativeScopes)
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("scopes drifted from contracts:\n got %v\nwant %v", got, want)
	}
}
