package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDataOwnerPreventsCredentialStateReplacement(t *testing.T) {
	dir := t.TempDir()
	if err := checkDataOwner(dir, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	if err := checkDataOwner(dir, os.Geteuid()+1); err == nil {
		t.Fatal("a different user could replace private state with a file the service cannot read")
	}
	if err := checkDataOwner(filepath.Join(dir, "new"), os.Geteuid()); err != nil {
		t.Fatal(err)
	}
}
