package main

import (
	"bufio"
	"bytes"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Only transport changes: the page executes the migration, and each /__db call reaches the app's
// modernc connection before the page produces its next statement.
func TestUpgradeV48(t *testing.T) {
	t.Setenv("TAVERN_DB", filepath.Join(t.TempDir(), "v47.db"))
	openDB()
	defer closeDB()

	cmd := exec.CommandContext(t.Context(), "bun", "test/upgrade-v48.ts")
	cmd.Stderr = os.Stderr
	requests, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	replies, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer replies.Close()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(requests)
	// one bulk write carries every card body it moves
	scanner.Buffer(nil, 16<<20)
	for scanner.Scan() {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/__db", bytes.NewReader(scanner.Bytes()))
		req.Header.Set("Content-Type", "application/json")
		serveDB(w, req)
		if _, err := w.Body.WriteTo(replies); err != nil {
			t.Fatal(err)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	var version int
	if err := dbConn.QueryRowContext(t.Context(), "pragma user_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	if version < 48 {
		t.Fatalf("page left the app library at v%d", version)
	}
}
