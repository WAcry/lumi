// Package ledger stores the bus working set and append-only topic histories.
// Only unsettled messages are kept in memory. SQLite retains every outcome.
package ledger

import (
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"path/filepath"
	"reflect"
	"slices"
	"time"

	"github.com/WAcry/lumi/internal/core"
	_ "modernc.org/sqlite"
)

const (
	Queued   = "queued"
	Starting = "starting"
	Running  = "running"
	Idle     = "idle"
	Failed   = "failed"
	Stopped  = "stopped"

	Stored     = "stored"
	Delivering = "delivering"
	InContext  = "in_context"
	Settled    = "settled"
)

type Thread struct {
	ID            core.ThreadID  `json:"id"`
	Machine       core.MachineID `json:"machine"`
	Parent        core.ThreadID  `json:"parent,omitempty"`
	Root          core.ThreadID  `json:"root"`
	Depth         int            `json:"depth"`
	Name          string         `json:"name"`
	Instance      string         `json:"instance"`
	Harness       core.Harness   `json:"harness"`
	core.Settings                // Keep model and effort at the top level of existing ledger rows.
	Effective     core.Settings  `json:"effective"`
	Activity      time.Time      `json:"activity"`
	Pinned        bool           `json:"pinned"`
	Order         int            `json:"order"`
	Archived      bool           `json:"archived"`
	Cwd           string         `json:"cwd"`
	State         string         `json:"state"`
	Loaded        bool           `json:"loaded"`
	RetryHeld     bool           `json:"retry_held,omitempty"`
	LoadRequested bool           `json:"load_requested,omitempty"`
	Problem       string         `json:"problem,omitempty"`
	Requests      []core.Request `json:"requests,omitempty"`
	Blocked       bool           `json:"blocked,omitempty"`
	Held          bool           `json:"held,omitempty"`
	Wakes         int            `json:"wakes,omitempty"`
	Paused        bool           `json:"paused,omitempty"`
	NativeID      string         `json:"native_id,omitempty"`
	Turn          int            `json:"turn"`
	Created       time.Time      `json:"created"`
}

type Message struct {
	ID           core.MessageID `json:"id"`
	From         core.ThreadID  `json:"sender"`
	To           core.ThreadID  `json:"recipient"`
	Text         string         `json:"body"`
	Parts        []core.Part    `json:"parts,omitempty"`
	ContextSeq   int64          `json:"context_seq,omitempty"`
	Kind         string         `json:"kind"`
	NeedsReply   bool           `json:"needs_reply"`
	Urgent       bool           `json:"urgent"`
	ReplyTo      core.MessageID `json:"reply_to"`
	WakeGroup    string         `json:"wake_group"`
	State        string         `json:"state"`
	Outcome      string         `json:"outcome"`
	Error        string         `json:"error,omitempty"`
	StoredAt     time.Time      `json:"stored_at"`
	DeliveringAt time.Time      `json:"delivering_at"`
	ContextAt    time.Time      `json:"in_context_at"`
	SettledAt    time.Time      `json:"settled_at"`
}

type Grant struct{ Reader, Target core.ThreadID }
type State struct {
	Threads map[core.ThreadID]Thread
	Pending []Message // insertion order
	Grants  map[Grant]bool
	Nudges  map[string]core.MessageID
}

// Values are immutable, including a thread's Requests slice.
func (s State) Clone() State {
	return State{maps.Clone(s.Threads), slices.Clone(s.Pending), maps.Clone(s.Grants), maps.Clone(s.Nudges)}
}

type DB struct {
	*sql.DB
	Machine core.MachineID
	BlobDir string
}

func Open(path string) (*DB, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
 PRAGMA journal_mode=WAL;
 PRAGMA synchronous=FULL;
 PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS machine(id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS threads(
  id TEXT PRIMARY KEY, data TEXT NOT NULL,
  machine AS (data->>'machine'), parent AS (data->>'parent'), native_id AS (data->>'native_id'),
  instance AS (data->>'instance'), state AS (data->>'state'), loaded AS (data->>'loaded'));
 CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, data TEXT NOT NULL,
  sender AS (data->>'sender'), recipient AS (data->>'recipient'), body AS (data->>'body'),
  state AS (data->>'state'), outcome AS (data->>'outcome'),
  needs_reply AS (data->>'needs_reply'), reply_to AS (data->>'reply_to'), wake_group AS (data->>'wake_group'),
  urgent AS (data->>'urgent'), stored_at AS (data->>'stored_at'), delivering_at AS (data->>'delivering_at'),
  in_context_at AS (data->>'in_context_at'), settled_at AS (data->>'settled_at'));
 CREATE INDEX IF NOT EXISTS pending ON messages(state) WHERE state!='settled';
 CREATE TABLE IF NOT EXISTS grants(reader TEXT,target TEXT,PRIMARY KEY(reader,target));
 CREATE TABLE IF NOT EXISTS nudges(cycle TEXT PRIMARY KEY,message TEXT);
 CREATE TABLE IF NOT EXISTS events(topic TEXT,seq INTEGER,data TEXT,PRIMARY KEY(topic,seq));
 CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,result BLOB,expires INTEGER);
 CREATE INDEX IF NOT EXISTS expiry ON commands(expires);
 CREATE TABLE IF NOT EXISTS cursors(reader TEXT,target TEXT,seq INTEGER,PRIMARY KEY(reader,target));
 CREATE TABLE IF NOT EXISTS drafts(thread TEXT PRIMARY KEY,parts TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS prefs(device TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(device,key));
 CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,refs INTEGER DEFAULT 0,expires INTEGER NOT NULL);
 UPDATE threads SET data=json_set(data,'$.activity',coalesce(
   (SELECT data->>'at' FROM events WHERE topic='thread/'||threads.id ORDER BY seq DESC LIMIT 1),
   data->>'created')) WHERE data->>'activity' IS NULL;
 INSERT INTO machine SELECT ? WHERE NOT EXISTS (SELECT 1 FROM machine);
 `, core.NewMachineID())
	d := &DB{DB: db, BlobDir: filepath.Join(filepath.Dir(path), "blobs")}
	if err == nil {
		err = db.QueryRow("SELECT id FROM machine").Scan(&d.Machine)
	}
	if err == nil {
		err = d.initSearch()
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return d, nil
}

func (d *DB) Load() (State, error) {
	s := State{Threads: make(map[core.ThreadID]Thread), Grants: make(map[Grant]bool), Nudges: make(map[string]core.MessageID)}
	for _, q := range []struct {
		query string
		scan  func(*sql.Rows) error
	}{
		{"SELECT data FROM threads", func(r *sql.Rows) error { var t Thread; err := scanJSON(r, &t); s.Threads[t.ID] = t; return err }},
		{"SELECT data FROM messages WHERE state!='settled' ORDER BY rowid", func(r *sql.Rows) error {
			var m Message
			err := scanJSON(r, &m)
			s.Pending = append(s.Pending, m)
			return err
		}},
		{"SELECT reader,target FROM grants", func(r *sql.Rows) error {
			var g Grant
			err := r.Scan(&g.Reader, &g.Target)
			s.Grants[g] = true
			return err
		}},
		{"SELECT cycle,message FROM nudges", func(r *sql.Rows) error {
			var key string
			var id core.MessageID
			err := r.Scan(&key, &id)
			s.Nudges[key] = id
			return err
		}},
	} {
		rows, err := d.Query(q.query)
		if err != nil {
			return s, err
		}
		for rows.Next() {
			if err = q.scan(rows); err != nil {
				rows.Close()
				return s, err
			}
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return s, err
		}
	}
	return s, nil
}
func scanJSON(r *sql.Rows, v any) error {
	var data []byte
	if err := r.Scan(&data); err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

type Record struct {
	Topic   string           `json:"topic"`
	Seq     int64            `json:"seq"`
	Data    json.RawMessage  `json:"ev"`
	Markers []core.MessageID `json:"-"` // input ids acknowledged by this event
}

func JSON(v any) json.RawMessage {
	p, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return p
}

// Commit makes a command result, state changes and their event sequence numbers
// durable together, before the bus submits input or publishes anything.
func (d *DB) Commit(old, next State, changed []Thread, events []Record, cmd string, result []byte) error {
	tx, err := d.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, t := range changed {
		if _, err = tx.Exec("INSERT INTO threads VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", t.ID, string(JSON(t))); err != nil {
			return err
		}
	}
	for g := range next.Grants {
		if !old.Grants[g] {
			if _, err = tx.Exec("INSERT INTO grants VALUES(?,?)", g.Reader, g.Target); err != nil {
				return err
			}
		}
	}
	for k, id := range next.Nudges {
		if old.Nudges[k] != id {
			if _, err = tx.Exec("INSERT OR REPLACE INTO nudges VALUES(?,?)", k, id); err != nil {
				return err
			}
		}
	}
	for k := range old.Nudges {
		if next.Nudges[k] == "" {
			if _, err = tx.Exec("DELETE FROM nudges WHERE cycle=?", k); err != nil {
				return err
			}
		}
	}
	ack := make(map[core.MessageID]int64)
	for i, e := range events {
		err = tx.QueryRow(`INSERT INTO events SELECT ?,coalesce(max(seq),0)+1,? FROM events WHERE topic=? RETURNING seq`, e.Topic, string(e.Data), e.Topic).Scan(&events[i].Seq)
		if err != nil {
			return err
		}
		if err = indexEvent(tx, events[i], nil); err != nil {
			return err
		}
		for _, id := range e.Markers {
			ack[id] = events[i].Seq
		}
		if e.Topic == "index" && events[i].Seq%256 == 0 {
			if _, err = tx.Exec("DELETE FROM events WHERE topic='index' AND seq<=?", events[i].Seq-1024); err != nil {
				return err
			}
		}
	}
	for i := range next.Pending {
		m := &next.Pending[i]
		added := i >= len(old.Pending)
		if !added && reflect.DeepEqual(old.Pending[i], *m) {
			continue
		}
		if m.State == InContext && m.ContextSeq == 0 {
			m.ContextSeq = ack[m.ID]
		}
		if _, err = tx.Exec("INSERT INTO messages VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", m.ID, string(JSON(m))); err != nil {
			return err
		}
		if added || m.State == Settled {
			if err = updateBlobs(tx, m, added); err != nil {
				return err
			}
		}
	}
	if cmd != "" {
		if err = storeCommand(tx, cmd, result); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (d *DB) Command(id string) (json.RawMessage, error) {
	var data []byte
	err := d.QueryRow("SELECT result FROM commands WHERE id=? AND expires>?", id, time.Now().Unix()).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return data, err
}
func storeCommand(tx *sql.Tx, id string, data []byte) error {
	now := time.Now().Unix()
	if _, err := tx.Exec("DELETE FROM commands WHERE expires<=?", now); err != nil {
		return err
	}
	_, err := tx.Exec("INSERT OR IGNORE INTO commands VALUES(?,?,?)", id, []byte(data), now+86400)
	return err
}
func (d *DB) SaveCommand(id string, data []byte) error {
	return d.save(id, data, "")
}

func (d *DB) save(id string, data []byte, query string, args ...any) error {
	tx, err := d.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if query != "" {
		if _, err = tx.Exec(query, args...); err != nil {
			return err
		}
	}
	if err = storeCommand(tx, id, data); err != nil {
		return err
	}
	return tx.Commit()
}
func (d *DB) Bounds(topic string) (first, last int64, err error) {
	err = d.QueryRow(`SELECT coalesce((SELECT min(seq) FROM events WHERE topic=?),0),
		coalesce((SELECT max(seq) FROM events WHERE topic=?),0)`, topic, topic).Scan(&first, &last)
	return
}

// Page releases the SQLite connection between chunks so a large replay
// neither pins the writer nor loads the entire session into memory.
func (d *DB) Page(topic string, since, through int64) ([]Record, error) {
	return d.readPage(topic, "SELECT seq,data FROM events WHERE topic=? AND seq>? AND seq<=? ORDER BY seq LIMIT 256", topic, since, through)
}

// Before reads from the cursor backwards so even a byte-limited page ends
// immediately before it. After reads forwards from the same index.
func (d *DB) Before(topic string, before int64, limit int) ([]Record, error) {
	return d.readPage(topic, "SELECT seq,data FROM events WHERE topic=? AND seq<? ORDER BY seq DESC LIMIT ?", topic, before, limit)
}

func (d *DB) After(topic string, after int64, limit int) ([]Record, error) {
	return d.readPage(topic, "SELECT seq,data FROM events WHERE topic=? AND seq>? ORDER BY seq LIMIT ?", topic, after, limit)
}

func (d *DB) readPage(topic, query string, args ...any) ([]Record, error) {
	rows, err := d.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Record
	size := 0
	for rows.Next() {
		e := Record{Topic: topic}
		var data []byte
		if err = rows.Scan(&e.Seq, &data); err != nil {
			return nil, err
		}
		e.Data = data
		if size+len(data) > 1<<20-1024 && len(out) > 0 {
			break
		}
		size += len(data) + 1
		out = append(out, e)
	}
	return out, rows.Err()
}
