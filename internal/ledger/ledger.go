// Package ledger stores the bus working set and append-only topic histories.
// Only unsettled messages are kept in memory. SQLite retains every outcome.
package ledger

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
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

// Fork pins an inherited prefix of the source's local ledger. Parent is
// independent: it identifies who delegated work, not whose history to read.
type Fork struct {
	Mode    string          `json:"mode"`
	Edit    int64           `json:"edit,omitempty"` // source input copied to the initial draft
	Native  core.NativeFork `json:"native"`
	Source  core.ThreadID   `json:"source"`
	Through int64           `json:"through"` // inclusive event seq at the fork point
}

type Thread struct {
	ID          core.ThreadID  `json:"id"`
	Machine     core.MachineID `json:"machine"`
	Parent      core.ThreadID  `json:"parent,omitempty"`  // delegation and cancellation
	SideOf      core.ThreadID  `json:"side_of,omitempty"` // current home in the UI, independent of history
	NativeAgent bool           `json:"native_agent,omitempty"`
	// Non-nil until the first side question is acknowledged. Empty means
	// capture activity when the user first submits, otherwise replay it.
	PendingIntro     *string         `json:"pending_intro,omitempty"`
	ActiveAgents     int             `json:"active_agents,omitempty"`
	CanFork          bool            `json:"can_fork,omitempty"`
	Fork             *Fork           `json:"fork,omitempty"`
	Contacts         []core.ThreadID `json:"contacts,omitempty"`
	Root             core.ThreadID   `json:"root"`
	Depth            int             `json:"depth"`
	Name             string          `json:"name"`
	AutoName         bool            `json:"auto_name,omitempty"`
	Instance         string          `json:"instance"`
	Harness          core.Harness    `json:"harness"`
	core.Settings    `json:"settings"`
	Effective        core.Settings  `json:"effective"`
	Activity         time.Time      `json:"activity"`
	TurnAt           time.Time      `json:"turn_at,omitzero"`
	ReplyAt          time.Time      `json:"reply_at,omitzero"`
	Pinned           bool           `json:"pinned"`
	Order            int            `json:"order"`
	Archived         bool           `json:"archived"`
	ArchiveChangedAt time.Time      `json:"archive_changed_at,omitzero"`
	Cwd              string         `json:"cwd"`
	State            string         `json:"state"`
	Loaded           bool           `json:"loaded"`
	Problem          string         `json:"problem,omitempty"`
	Requests         []core.Request `json:"requests,omitempty"`
	Held             bool           `json:"held,omitempty"`
	Wakes            int            `json:"wakes,omitempty"`
	Paused           bool           `json:"paused,omitempty"`
	NativeID         string         `json:"native_id,omitempty"`
	NativePath       string         `json:"native_path,omitempty"`
	Turn             int            `json:"turn"`
	Created          time.Time      `json:"created"`

	SnoozedUntil  string `json:"snoozed_until,omitempty"`
	TriageVersion uint64 `json:"triage_version,omitempty"`
}

type Message struct {
	ID           core.MessageID `json:"id"`
	From         core.ThreadID  `json:"sender"`
	To           core.ThreadID  `json:"recipient"`
	Text         string         `json:"body"`
	Parts        []core.Part    `json:"parts,omitempty"`
	SideContext  string         `json:"side_context,omitempty"` // intro acknowledged with the first side question, reused on edit
	ContextSeq   int64          `json:"context_seq,omitempty"`
	Kind         string         `json:"kind"`
	NeedsReply   bool           `json:"needs_reply"`
	Steer        bool           `json:"steer,omitempty"`
	TargetTurn   int            `json:"target_turn,omitempty"`
	Request      string         `json:"request,omitempty"`
	Answers      []core.Answer  `json:"answers,omitempty"`
	ReplyTo      core.MessageID `json:"reply_to"`
	State        string         `json:"state"`
	Outcome      string         `json:"outcome"`
	Error        string         `json:"error,omitempty"`
	StoredAt     time.Time      `json:"stored_at"`
	DeliveringAt time.Time      `json:"delivering_at"`
	ContextAt    time.Time      `json:"in_context_at"`
	SettledAt    time.Time      `json:"settled_at"`
}

type State struct {
	Threads map[core.ThreadID]Thread
	Pending []Message // insertion order
	Nudges  map[string]core.MessageID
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
	// Only an empty database can be initialized. Check the layout before
	// switching journal modes or allowing any writes to an existing ledger.
	var version int
	var initialized bool
	err = db.QueryRow(`SELECT user_version, EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table') FROM pragma_user_version`).Scan(&version, &initialized)
	if err == nil && version != 3 && (initialized || version != 0) {
		err = fmt.Errorf("unsupported Lumi database format %d at %s, use a fresh LUMI_HOME", version, path)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	_, err = db.Exec(`
 PRAGMA journal_mode=WAL;
 PRAGMA synchronous=FULL;
 PRAGMA busy_timeout=5000;
 BEGIN;
 CREATE TABLE IF NOT EXISTS machine(id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS threads(
  id TEXT PRIMARY KEY, data TEXT NOT NULL,
  machine AS (data->>'machine'), parent AS (data->>'parent'), native_id AS (data->>'native_id'),
  instance AS (data->>'instance'), state AS (data->>'state'), loaded AS (data->>'loaded'));
 CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, data TEXT NOT NULL,
  sender AS (data->>'sender'), recipient AS (data->>'recipient'), body AS (data->>'body'),
  state AS (data->>'state'), outcome AS (data->>'outcome'),
  needs_reply AS (data->>'needs_reply'), reply_to AS (data->>'reply_to'),
  steer AS (data->>'steer'), stored_at AS (data->>'stored_at'), delivering_at AS (data->>'delivering_at'),
  in_context_at AS (data->>'in_context_at'), settled_at AS (data->>'settled_at'));
 CREATE INDEX IF NOT EXISTS pending ON messages(state) WHERE state!='settled';
 CREATE TABLE IF NOT EXISTS nudges(cycle TEXT PRIMARY KEY,message TEXT);
 CREATE TABLE IF NOT EXISTS events(topic TEXT,seq INTEGER,data TEXT,PRIMARY KEY(topic,seq));
 CREATE INDEX IF NOT EXISTS request_events ON events(topic,(data->>'$.request.id'),seq DESC)
  WHERE data->>'kind' IN ('request','request.resolved');
 CREATE INDEX IF NOT EXISTS inputs ON events(topic,seq) WHERE data->>'kind'='input';
 CREATE INDEX IF NOT EXISTS user_messages ON events(topic,seq) WHERE `+userMessageFilter+`;
 CREATE TABLE IF NOT EXISTS conversations(n INTEGER PRIMARY KEY,thread TEXT UNIQUE NOT NULL);
 CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
  body, parts, content='', columnsize=0, prefix='2 3', tokenize='unicode61 remove_diacritics 2');
 CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,result BLOB,expires INTEGER);
 CREATE INDEX IF NOT EXISTS expiry ON commands(expires);
 CREATE TABLE IF NOT EXISTS drafts(thread TEXT NOT NULL,version TEXT NOT NULL,device TEXT NOT NULL,
    parts TEXT NOT NULL,PRIMARY KEY(thread,version));
 CREATE TABLE IF NOT EXISTS draft_receipts(command TEXT PRIMARY KEY) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS prefs(device TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(device,key));
 CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,expires INTEGER);
 INSERT INTO machine SELECT ? WHERE NOT EXISTS (SELECT 1 FROM machine);
 PRAGMA user_version=3;
 COMMIT;
 `, core.NewMachineID())
	d := &DB{DB: db, BlobDir: filepath.Join(filepath.Dir(path), "blobs")}
	if err == nil {
		err = db.QueryRow("SELECT id FROM machine").Scan(&d.Machine)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return d, nil
}

func (d *DB) Load() (State, error) {
	s := State{Threads: make(map[core.ThreadID]Thread), Nudges: make(map[string]core.MessageID)}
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
	// A revision is visible as soon as this transaction commits. Seed its
	// draft here, before a renderer or a retry can observe an empty editor.
	for _, t := range changed {
		if t.Fork != nil && t.Fork.Edit > 0 && old.Threads[t.ID].ID == "" {
			if _, err = tx.Exec(`INSERT INTO drafts(thread,version,device,parts)
                SELECT ?, ?, '', coalesce(data->'parts',json_array(json_object('kind','text','text',data->>'text')))
				FROM events WHERE topic=? AND seq=?`, t.ID, t.ID, "thread/"+string(t.Fork.Source), t.Fork.Edit); err != nil {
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
		if err = indexEvent(tx, events[i]); err != nil {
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
		// Reconciliation can confirm and settle a message in this same
		// commit. The input marker, not the final state, proves delivery.
		if seq, ok := ack[m.ID]; ok && m.ContextSeq == 0 {
			m.ContextSeq = seq
		}
		if _, err = tx.Exec("INSERT INTO messages VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", m.ID, string(JSON(m))); err != nil {
			return err
		}
		if added {
			if err = retainImages(tx, m.Parts); err != nil {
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

var ErrNoForkPoint = errors.New("choose a completed turn to fork from")

// EditAt selects the boundary before the original user input. Mid-turn
// steering and answers to questions are not standalone prompts.
func (d *DB) EditAt(source Thread, seq int64) (*Fork, *string, error) {
	topic := "thread/" + string(source.ID)
	var previous int64
	var intro *string
	// A live side question can contain activity newer than the pinned
	// native fork. Restore that exact snapshot when editing its prompt.
	err := d.QueryRow(`SELECT coalesce((SELECT seq FROM events WHERE topic=? AND seq<?
		AND data->>'kind'='turn.completed' AND data->>'outcome'='done' ORDER BY seq DESC LIMIT 1),0),
		(SELECT m.data->>'side_context' FROM messages m WHERE m.id=e.data->>'$.markers[0]'
		 AND m.data->>'context_seq'=e.seq AND m.data->>'recipient'=?)
		FROM events e WHERE topic=? AND seq=? AND data->>'kind'='input'
		AND data->>'origin'='user' AND data->>'answerTo' IS NULL AND NOT coalesce(data->>'steer',0)`,
		topic, seq, source.ID, topic, seq).Scan(&previous, &intro)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, errors.New("choose the user message that started a turn")
	}
	if err != nil {
		return nil, nil, err
	}
	if previous > 0 {
		f, err := d.ForkAt(source.ID, previous)
		return f, intro, err
	}
	return Beginning(source), intro, nil
}

// The first local turn of a branch already has an inherited prefix.
func Beginning(source Thread) *Fork {
	f := &Fork{Source: source.ID}
	if source.Fork != nil {
		f.Native = source.Fork.Native
	}
	return f
}

// ForkAt pins the ledger and the native transcript at the same successful
// completion. A zero sequence selects the most recent usable native point.
// Missing metadata on a completed turn does not make the history empty.
func (d *DB) ForkAt(source core.ThreadID, seq int64) (*Fork, error) {
	f := &Fork{Source: source}
	query := `SELECT seq, coalesce(data->>'forkSession',''), coalesce(data->>'forkPoint','')
        FROM events WHERE topic=? AND data->>'kind'='turn.completed' AND data->>'outcome'='done'`
	args := []any{"thread/" + string(source)}
	if seq != 0 {
		query += " AND seq=?"
		args = append(args, seq)
	}
	latest := func(q string) error {
		return d.QueryRow(q+" ORDER BY seq DESC LIMIT 1", args...).Scan(&f.Through, &f.Native.Session, &f.Native.Point)
	}
	err := latest(query)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoForkPoint
	}
	if err != nil {
		return nil, err
	}
	if f.Native.Session == "" || f.Native.Point == "" {
		if seq == 0 {
			err = latest(query + ` AND data->>'forkSession'<>'' AND data->>'forkPoint'<>''`)
			if err == nil {
				return f, nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
		}
		return nil, errors.New("the client did not save a fork point for this turn")
	}
	return f, nil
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
