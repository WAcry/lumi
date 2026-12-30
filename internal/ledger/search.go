package ledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

// The table's existence is the migration marker. Creation and backfill
// commit together, so a failed or interrupted migration can simply retry.
func (d *DB) initSearch() error {
	tx, err := d.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var exists bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='search')").Scan(&exists); err != nil || exists {
		return err
	}
	start := time.Now()
	if _, err = tx.Exec(`CREATE VIRTUAL TABLE search USING fts5(
		body, thread, seq UNINDEXED, message UNINDEXED, role UNINDEXED, sender UNINDEXED, at UNINDEXED,
		tokenize='unicode61 remove_diacritics 2')`); err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT topic,seq,data FROM events
		WHERE topic GLOB 'thread/*' AND data->>'kind' IN ('input','message')
		ORDER BY julianday(data->>'at'),rowid`)
	if err != nil {
		return err
	}
	defer rows.Close()
	n := 0
	var last searchPosition
	for rows.Next() {
		var e Record
		var data []byte
		if err = rows.Scan(&e.Topic, &e.Seq, &data); err != nil {
			return err
		}
		e.Data = data
		if err = indexEvent(tx, e, &last); err != nil {
			return err
		}
		n++
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = tx.Commit(); err == nil && n > 0 {
		slog.Info("backfilled message search", "events", n, "elapsed", time.Since(start))
	}
	return err
}

type searchPosition struct {
	at    time.Time
	rowid int64
}

// During chronological backfill last tracks the newest event written so far.
// Live commits can arrive out of order from independent sessions.
func indexEvent(tx *sql.Tx, record Record, last *searchPosition) error {
	thread, ok := strings.CutPrefix(record.Topic, "thread/")
	if !ok {
		return nil
	}
	var e core.Event
	if err := json.Unmarshal(record.Data, &e); err != nil {
		return err
	}
	rowid := max(e.At.UnixNano(), 1)
	add := func(text, role string, message core.MessageID, sender core.ThreadID) error {
		if text == "" {
			return nil
		}
		// Skip lookups during ordered backfill. SQLite's julianday has
		// millisecond precision, so sub-millisecond events can still arrive
		// out of order. In that case use the same path as a live commit.
		if last != nil && !e.At.Before(last.at) {
			rowid = max(rowid, last.rowid+1)
			last.at = e.At
		} else if e.At.IsZero() {
			if err := tx.QueryRow("SELECT coalesce(max(rowid),0)+1 FROM search").Scan(&rowid); err != nil {
				return err
			}
		} else if err := tx.QueryRow(`WITH RECURSIVE slot(id) AS (
			VALUES(?) UNION ALL SELECT id+1 FROM slot
			WHERE EXISTS(SELECT 1 FROM search WHERE rowid=slot.id))
			SELECT max(id) FROM slot`, rowid).Scan(&rowid); err != nil {
			return err
		}
		_, err := tx.Exec(`INSERT INTO search(rowid,body,thread,seq,message,role,sender,at) VALUES(?,?,?,?,?,?,?,?)`,
			rowid, searchBody(text), thread, record.Seq, message, role, sender, e.At.Format(time.RFC3339Nano))
		if last != nil {
			last.rowid = max(last.rowid, rowid)
		}
		rowid++
		return err
	}
	switch e.Kind {
	case core.EvMessage:
		return add(e.Text, "assistant", "", "")
	case core.EvInput:
		if e.Origin == core.OriginUser {
			var id core.MessageID
			if len(e.Markers) == 1 {
				id = e.Markers[0]
			}
			if err := add(e.Text, "user", id, ""); err != nil {
				return err
			}
		}
		for _, m := range e.Delivered {
			if m.From != "lumi" && m.From != "" {
				if err := add(m.Text, "agent", m.ID, m.From); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func cjk(r rune) bool {
	return r >= 0x1100 && unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// Exactly one extra space on each side, even between adjacent runes.
// This is reversible without storing a second copy of the message.
func searchBody(text string) string {
	var b strings.Builder
	start := 0
	for i, r := range text {
		if cjk(r) {
			b.WriteString(text[start:i])
			b.WriteByte(' ')
			b.WriteRune(r)
			b.WriteByte(' ')
			start = i + utf8.RuneLen(r)
		}
	}
	if start == 0 {
		return text
	}
	b.WriteString(text[start:])
	return b.String()
}

func quotePhrase(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, "\x00", " "), `"`, `""`) + `"`
}

func searchMatch(query string, thread core.ThreadID) string {
	var terms []string
	for term := range strings.FieldsSeq(query) {
		if strings.IndexFunc(term, func(r rune) bool {
			return unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.Is(unicode.Co, r)
		}) < 0 {
			continue
		}
		phrase := quotePhrase(searchBody(term))
		if last, _ := utf8.DecodeLastRuneInString(term); !cjk(last) {
			phrase += "*"
		}
		terms = append(terms, phrase)
	}
	if len(terms) == 0 {
		return ""
	}
	match := "body : (" + strings.Join(terms, " AND ") + ")"
	if thread != "" {
		// Intersect posting lists before reading the matching messages.
		match += " AND thread : " + quotePhrase(string(thread))
	}
	return match
}

type SearchHit struct {
	Thread  core.ThreadID  `json:"thread"`
	Seq     int64          `json:"seq"`
	Message core.MessageID `json:"message,omitempty"`
	Role    string         `json:"role"`
	Sender  core.ThreadID  `json:"sender,omitempty"`
	At      time.Time      `json:"at"`
	Snippet string         `json:"snippet"`
}

type SearchPage struct {
	Hits   []SearchHit `json:"hits"`
	Cursor int64       `json:"cursor,omitempty,string"`
}

// JSON message text is valid UTF-8, so this marker cannot occur in it.
const matchStart = "\xff"

func (d *DB) Search(ctx context.Context, query string, thread core.ThreadID, cursor int64, limit int) (SearchPage, error) {
	page := SearchPage{Hits: []SearchHit{}}
	match := searchMatch(query, thread)
	if match == "" {
		return page, nil
	}
	if limit <= 0 {
		limit = 30
	}
	limit = min(limit, 100)
	q := `SELECT rowid,thread,seq,message,role,sender,at,highlight(search,0,?,'')
		FROM search WHERE search MATCH ?`
	args := []any{matchStart, match}
	if thread != "" {
		q += " AND thread=?"
		args = append(args, thread)
	}
	if cursor > 0 {
		q += " AND rowid<?"
		args = append(args, cursor)
	}
	// Walk the posting list backwards without sorting all the hits.
	rows, err := d.QueryContext(ctx, q+" ORDER BY rowid DESC LIMIT ?", append(args, limit+1)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	var rowid int64
	for rows.Next() {
		if len(page.Hits) == limit {
			page.Cursor = rowid
			break
		}
		var h SearchHit
		var at, marked string
		if err = rows.Scan(&rowid, &h.Thread, &h.Seq, &h.Message, &h.Role, &h.Sender, &at, &marked); err != nil {
			return page, err
		}
		if h.At, err = time.Parse(time.RFC3339Nano, at); err != nil {
			return page, err
		}
		h.Snippet = searchSnippet(marked)
		page.Hits = append(page.Hits, h)
	}
	return page, rows.Err()
}

// Let FTS locate the first actual phrase, including prefix matches, accents
// and punctuation. Undo only the spaces added by searchBody.
func searchSnippet(marked string) string {
	first := strings.Index(marked, matchStart)
	body := strings.ReplaceAll(marked, matchStart, "")
	var text []rune
	start := 0
	var prev rune
	for i, r := range body {
		if i == first {
			start = max(0, len(text)-60)
		}
		if r == ' ' {
			next, _ := utf8.DecodeRuneInString(body[i+1:])
			if cjk(prev) || cjk(next) {
				prev = r
				continue
			}
		}
		prev = r
		text = append(text, r)
		if i >= first && len(text)-start > 200 {
			break
		}
	}
	text = text[start:]
	if start > 0 {
		text[0] = '…'
	}
	if len(text) > 200 {
		text = text[:200]
		text[199] = '…'
	}
	return string(text)
}
