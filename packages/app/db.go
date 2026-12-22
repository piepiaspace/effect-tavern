// The library: SQLite on a file in the app's user data directory, one connection for the app's life, so the page's
// begin and commit land on it in order. The page reaches it through web/sqlite.ts, one synchronous request per
// statement to /__db, which keeps the server's data.ts synchronous.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	_ "modernc.org/sqlite"
)

type dbStep struct {
	Required string `json:"required,omitempty"`
	SQL      string `json:"sql"`
	Params   []any  `json:"params"`
	Mode     string `json:"mode"` // exec | run | rows
}

type dbCall struct {
	dbStep
	Steps []dbStep `json:"steps"`
}

var (
	dbMu    sync.Mutex
	dbPath  string
	db      *sql.DB
	dbConn  *sql.Conn
	dbStmts map[string]*sql.Stmt
)

const maxPreparedStmts = 256

func clearPreparedLocked() {
	for _, stmt := range dbStmts {
		stmt.Close()
	}
	dbStmts = nil
}

func prepareLocked(ctx context.Context, query string) (*sql.Stmt, error) {
	if dbStmts == nil {
		dbStmts = make(map[string]*sql.Stmt)
	}
	if stmt, ok := dbStmts[query]; ok {
		return stmt, nil
	}
	if len(dbStmts) >= maxPreparedStmts {
		clearPreparedLocked()
		dbStmts = make(map[string]*sql.Stmt)
	}
	stmt, err := dbConn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	dbStmts[query] = stmt
	return stmt, nil
}

func openDBLocked(path string) error {
	var err error
	if db, err = sql.Open("sqlite", path); err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	if dbConn, err = db.Conn(context.Background()); err != nil {
		db.Close()
		db = nil
		return err
	}
	if _, err = dbConn.ExecContext(context.Background(), "pragma synchronous = normal; pragma temp_store = memory; pragma busy_timeout = 5000;"); err != nil {
		dbConn.Close()
		dbConn = nil
		db.Close()
		db = nil
		return err
	}
	dbPath = path
	return nil
}

func openDB() {
	path := os.Getenv("TAVERN_DB") // tests: a library of their own
	if path == "" {
		dir, err := mygo.App.Path(mygo.PathUserData)
		if err != nil {
			log.Fatal(err)
		}
		path = filepath.Join(dir, "tavern.db")
	}
	dbMu.Lock()
	defer dbMu.Unlock()
	if err := openDBLocked(path); err != nil {
		log.Fatal(err)
	}
}

func closeDBLocked() {
	clearPreparedLocked()
	if dbConn != nil {
		dbConn.Close()
		dbConn = nil
	}
	if db != nil {
		db.Close()
		db = nil
	}
}

// closeDB on quit: the last connection's close checkpoints the WAL into the file.
func closeDB() {
	dbMu.Lock()
	defer dbMu.Unlock()
	closeDBLocked()
}

// serveDBReset backs up an incompatible legacy library file beside itself and opens a fresh one, so desktop and
// Android users who cannot reach the private data directory can recover in one click without losing the old file.
func serveDBReset(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		json.NewEncoder(w).Encode(map[string]string{"error": "POST required"})
		return
	}
	dbMu.Lock()
	defer dbMu.Unlock()
	if dbPath == "" {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{"error": "database not initialized"})
		return
	}
	path := dbPath
	closeDBLocked()
	backup := fmt.Sprintf("%s.v0-%s.bak", path, time.Now().UTC().Format("20060102-150405"))
	if _, err := os.Stat(path); err == nil {
		if err := os.Rename(path, backup); err != nil {
			_ = openDBLocked(path)
			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
	}
	_ = os.Remove(path + "-wal")
	_ = os.Remove(path + "-shm")
	if err := openDBLocked(path); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"backup": filepath.Base(backup)})
}

// param: JSON numbers as SQLite would take them from bun:sqlite, integers as integers.
func param(v any) any {
	n, ok := v.(json.Number)
	if !ok {
		return v
	}
	if i, err := n.Int64(); err == nil {
		return i
	}
	f, _ := n.Float64()
	return f
}

type requiredRow string

func (e requiredRow) Error() string { return string(e) }

func serveDB(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	fail := func(status int, err error) {
		w.WriteHeader(status)
		body := map[string]string{"error": err.Error()}
		var missing requiredRow
		if errors.As(err, &missing) {
			body["code"] = "required-row"
		}
		json.NewEncoder(w).Encode(body)
	}
	var c dbCall
	dec := json.NewDecoder(r.Body)
	dec.UseNumber()
	if err := dec.Decode(&c); err != nil {
		fail(http.StatusBadRequest, err)
		return
	}
	dbMu.Lock()
	defer dbMu.Unlock()
	if dbConn == nil {
		fail(http.StatusServiceUnavailable, errors.New("database closed"))
		return
	}
	ctx := context.Background()
	var result any
	var err error
	switch c.Mode {
	case "batch":
		var results []any
		results, err = dbBatch(ctx, c.Steps, "begin immediate")
		result = map[string]any{"results": results}
	case "read-batch":
		var results []any
		results, err = dbReadBatch(ctx, c.Steps)
		result = map[string]any{"results": results}
	default:
		result, err = dbSingle(ctx, c.dbStep)
	}
	if err != nil {
		status := http.StatusUnprocessableEntity
		if errors.Is(err, errDBMode) {
			status = http.StatusBadRequest
		}
		fail(status, err)
		return
	}
	json.NewEncoder(w).Encode(result)
}

var errDBMode = errors.New("unknown database operation")

func dbReadBatch(ctx context.Context, steps []dbStep) ([]any, error) {
	if len(steps) == 0 {
		return []any{}, nil
	}
	if len(steps) == 1 {
		result, err := dbSingle(ctx, steps[0])
		if err != nil {
			return nil, err
		}
		return []any{result}, nil
	}
	return dbBatch(ctx, steps, "begin deferred")
}

func dbBatch(ctx context.Context, steps []dbStep, beginSQL string) ([]any, error) {
	if _, err := dbConn.ExecContext(ctx, beginSQL); err != nil {
		return nil, err
	}
	committed := false
	defer func() {
		if !committed {
			dbConn.ExecContext(ctx, "rollback")
		}
	}()
	results := make([]any, 0, len(steps))
	for _, step := range steps {
		result, err := dbSingle(ctx, step)
		if err != nil {
			return nil, err
		}
		results = append(results, result)
	}
	if _, err := dbConn.ExecContext(ctx, "commit"); err != nil {
		return nil, err
	}
	committed = true
	return results, nil
}

func dbSingle(ctx context.Context, c dbStep) (any, error) {
	for i, p := range c.Params {
		c.Params[i] = param(p)
	}
	switch c.Mode {
	case "exec":
		// exec runs multi-statement SQL, pragmas, DDL, or vacuum; drop cached statements first so none pin schema/vacuum,
		// except routine `pragma incremental_vacuum` which never alters schema and runs during turn GC.
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(c.SQL)), "pragma incremental_vacuum") {
			clearPreparedLocked()
		}
		res, err := dbConn.ExecContext(ctx, c.SQL, c.Params...)
		if err != nil {
			return nil, err
		}
		n, _ := res.RowsAffected()
		id, _ := res.LastInsertId()
		return map[string]int64{"changes": n, "lastInsertRowid": id}, nil
	case "run":
		stmt, err := prepareLocked(ctx, c.SQL)
		if err != nil {
			return nil, err
		}
		res, err := stmt.ExecContext(ctx, c.Params...)
		if err != nil {
			return nil, err
		}
		n, _ := res.RowsAffected()
		id, _ := res.LastInsertId()
		return map[string]int64{"changes": n, "lastInsertRowid": id}, nil
	case "rows":
		stmt, err := prepareLocked(ctx, c.SQL)
		if err != nil {
			return nil, err
		}
		rows, err := stmt.QueryContext(ctx, c.Params...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		cols, err := rows.Columns()
		if err != nil {
			return nil, err
		}
		out := [][]any{}
		ptrs := make([]any, len(cols))
		for rows.Next() {
			vals := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				return nil, err
			}
			for i, v := range vals {
				if b, ok := v.([]byte); ok {
					vals[i] = string(b)
				}
			}
			out = append(out, vals)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if c.Required != "" && len(out) == 0 {
			return nil, requiredRow(c.Required)
		}
		return map[string]any{"columns": cols, "rows": out}, nil
	default:
		return nil, errDBMode
	}
}

// readDefaultProxy reads the app-wide default proxy saved in the library's `network` table.
// Returns "" for system proxy, "direct" when disabled (false), or the custom proxy URL.
func readDefaultProxy() string {
	dbMu.Lock()
	defer dbMu.Unlock()
	if dbConn == nil {
		return ""
	}
	var raw string
	err := dbConn.QueryRowContext(context.Background(), "select json from network where id = 1").Scan(&raw)
	if err != nil || raw == "" {
		return ""
	}
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return ""
	}
	switch v := value.(type) {
	case bool:
		if !v {
			return "direct"
		}
		return ""
	case string:
		if v == "" || v == "system" {
			return ""
		}
		return v
	default:
		return ""
	}
}
