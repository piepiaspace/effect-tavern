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
	"net/url"
	"os"
	"path/filepath"
	"runtime"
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
	dbMu         sync.RWMutex
	dbPath       string
	db           *sql.DB
	dbConn       *sql.Conn
	readDB       *sql.DB
	dbStmts      map[string]*sql.Stmt
	dbExplicitTx bool
)

const maxPreparedStmts = 256

func readOnlyDSN(path string) string {
	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(path),
		RawQuery: "_pragma=query_only(on)&_pragma=busy_timeout(5000)&_pragma=temp_store(memory)",
	}
	return u.String()
}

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
	ro, err := sql.Open("sqlite", readOnlyDSN(path))
	if err != nil {
		dbConn.Close()
		dbConn = nil
		db.Close()
		db = nil
		return err
	}
	maxReaders := max(4, runtime.GOMAXPROCS(0))
	ro.SetMaxOpenConns(maxReaders)
	ro.SetMaxIdleConns(maxReaders)
	if err = ro.PingContext(context.Background()); err != nil {
		ro.Close()
		dbConn.Close()
		dbConn = nil
		db.Close()
		db = nil
		return err
	}
	readDB = ro
	dbPath = path
	dbExplicitTx = false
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
	dbExplicitTx = false
	if readDB != nil {
		readDB.Close()
		readDB = nil
	}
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
	status, body := resetDB()
	if status != http.StatusOK {
		w.WriteHeader(status)
	}
	json.NewEncoder(w).Encode(body)
}

func resetDB() (int, map[string]string) {
	dbMu.Lock()
	defer dbMu.Unlock()
	if dbPath == "" {
		return http.StatusServiceUnavailable, map[string]string{"error": "database not initialized"}
	}
	path := dbPath
	closeDBLocked()
	backup := fmt.Sprintf("%s.v0-%s.bak", path, time.Now().UTC().Format("20060102-150405"))
	if _, err := os.Stat(path); err == nil {
		if err := os.Rename(path, backup); err != nil {
			_ = openDBLocked(path)
			return http.StatusInternalServerError, map[string]string{"error": err.Error()}
		}
	}
	_ = os.Remove(path + "-wal")
	_ = os.Remove(path + "-shm")
	if err := openDBLocked(path); err != nil {
		return http.StatusInternalServerError, map[string]string{"error": err.Error()}
	}
	return http.StatusOK, map[string]string{"backup": filepath.Base(backup)}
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
	result, err, closed := execDBCall(context.Background(), c)
	if closed {
		fail(http.StatusServiceUnavailable, errors.New("database closed"))
		return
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

func execDBCall(ctx context.Context, c dbCall) (any, error, bool) {
	if c.Mode == "read-batch" {
		dbMu.RLock()
		if dbConn == nil {
			dbMu.RUnlock()
			return nil, nil, true
		}
		if !dbExplicitTx && readDB != nil {
			results, err := dbReadBatchRO(ctx, readDB, c.Steps)
			dbMu.RUnlock()
			return map[string]any{"results": results}, err, false
		}
		dbMu.RUnlock()

		dbMu.Lock()
		defer dbMu.Unlock()
		if dbConn == nil {
			return nil, nil, true
		}
		results, err := dbReadBatch(ctx, c.Steps)
		return map[string]any{"results": results}, err, false
	}

	dbMu.Lock()
	defer dbMu.Unlock()
	if dbConn == nil {
		return nil, nil, true
	}
	switch c.Mode {
	case "batch":
		results, err := dbBatch(ctx, c.Steps, "begin immediate")
		return map[string]any{"results": results}, err, false
	default:
		result, err := dbSingle(ctx, c.dbStep)
		return result, err, false
	}
}

var errDBMode = errors.New("unknown database operation")

type sqlExecQueryer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func dbReadBatchRO(ctx context.Context, ro *sql.DB, steps []dbStep) ([]any, error) {
	if len(steps) == 0 {
		return []any{}, nil
	}
	if len(steps) == 1 {
		result, err := dbReadStep(ctx, ro, steps[0])
		if err != nil {
			return nil, err
		}
		return []any{result}, nil
	}
	tx, err := ro.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	results := make([]any, 0, len(steps))
	for _, step := range steps {
		result, err := dbReadStep(ctx, tx, step)
		if err != nil {
			return nil, err
		}
		results = append(results, result)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return results, nil
}

func dbReadStep(ctx context.Context, q sqlExecQueryer, c dbStep) (any, error) {
	for i, p := range c.Params {
		c.Params[i] = param(p)
	}
	switch c.Mode {
	case "rows":
		rows, err := q.QueryContext(ctx, c.SQL, c.Params...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		return scanRows(rows, c.Required)
	case "exec", "run":
		res, err := q.ExecContext(ctx, c.SQL, c.Params...)
		if err != nil {
			return nil, err
		}
		n, _ := res.RowsAffected()
		id, _ := res.LastInsertId()
		return map[string]int64{"changes": n, "lastInsertRowid": id}, nil
	default:
		return nil, errDBMode
	}
}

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

func scanRows(rows *sql.Rows, required string) (map[string]any, error) {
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
	if required != "" && len(out) == 0 {
		return nil, requiredRow(required)
	}
	return map[string]any{"columns": cols, "rows": out}, nil
}

// updateExplicitTx tracks whether dbConn is inside an explicit transaction started via `exec`.
// It scans top-level SQL statements while skipping comments, quoted literals, and trigger bodies.
func updateExplicitTx(sqlText string, inTx bool) bool {
	inTrigger := false
	i := 0
	n := len(sqlText)
	for i < n {
		var tokens []string
		for i < n {
			// Skip whitespace and comments.
			for i < n {
				c := sqlText[i]
				if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' {
					i++
					continue
				}
				if c == '-' && i+1 < n && sqlText[i+1] == '-' {
					i += 2
					for i < n && sqlText[i] != '\n' {
						i++
					}
					continue
				}
				if c == '/' && i+1 < n && sqlText[i+1] == '*' {
					i += 2
					for i+1 < n && !(sqlText[i] == '*' && sqlText[i+1] == '/') {
						i++
					}
					if i+1 < n {
						i += 2
					} else {
						i = n
					}
					continue
				}
				break
			}
			if i >= n {
				break
			}
			c := sqlText[i]
			if c == ';' {
				i++
				break
			}
			// Skip quoted strings and identifiers.
			if c == '\'' || c == '"' || c == '`' {
				quote := c
				i++
				for i < n {
					if sqlText[i] == quote {
						i++
						if i < n && sqlText[i] == quote {
							i++
							continue
						}
						break
					}
					i++
				}
				continue
			}
			if c == '[' {
				i++
				for i < n && sqlText[i] != ']' {
					i++
				}
				if i < n {
					i++
				}
				continue
			}
			if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' {
				start := i
				for i < n {
					ch := sqlText[i]
					if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' {
						i++
					} else {
						break
					}
				}
				tokens = append(tokens, strings.ToLower(sqlText[start:i]))
				continue
			}
			i++
		}
		if len(tokens) == 0 {
			continue
		}
		if inTrigger {
			if tokens[0] == "end" {
				inTrigger = false
			}
			continue
		}
		if tokens[0] == "create" {
			isTrigger := false
			for _, tok := range tokens[1:] {
				if tok == "trigger" {
					isTrigger = true
					break
				}
				if tok != "temp" && tok != "temporary" {
					break
				}
			}
			if isTrigger {
				// Trigger bodies start with `begin` and end with a standalone `end;` statement.
				for _, tok := range tokens[1:] {
					if tok == "begin" {
						inTrigger = true
						break
					}
				}
				continue
			}
		}
		switch tokens[0] {
		case "begin":
			inTx = true
		case "commit", "end":
			inTx = false
		case "rollback":
			if len(tokens) < 2 || tokens[1] != "to" {
				inTx = false
			}
		}
	}
	return inTx
}

func dbSingle(ctx context.Context, c dbStep) (any, error) {
	for i, p := range c.Params {
		c.Params[i] = param(p)
	}
	switch c.Mode {
	case "exec":
		// exec runs multi-statement SQL, pragmas, DDL, or vacuum; drop cached statements first so none pin schema/vacuum,
		// except routine `pragma incremental_vacuum` which never alters schema and runs during turn GC.
		trimmed := strings.TrimSpace(c.SQL)
		if !strings.HasPrefix(strings.ToLower(trimmed), "pragma incremental_vacuum") {
			clearPreparedLocked()
		}
		res, err := dbConn.ExecContext(ctx, c.SQL, c.Params...)
		if err != nil {
			if strings.EqualFold(trimmed, "rollback") {
				dbExplicitTx = false
			}
			return nil, err
		}
		dbExplicitTx = updateExplicitTx(c.SQL, dbExplicitTx)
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
		return scanRows(rows, c.Required)
	default:
		return nil, errDBMode
	}
}

// readDefaultProxy reads the app-wide default proxy saved in the library's `network` table.
// Returns "" for system proxy, "direct" when disabled (false), or the custom proxy URL.
func readDefaultProxy() string {
	var raw string
	var err error
	dbMu.RLock()
	if readDB == nil {
		dbMu.RUnlock()
		return ""
	}
	err = readDB.QueryRowContext(context.Background(), "select json from network where id = 1").Scan(&raw)
	dbMu.RUnlock()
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
