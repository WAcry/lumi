package ledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func indexEvent(tx *sql.Tx, record Record) error {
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
		// Independent sessions can commit out of order. Start at the event
		// timestamp and take the first free rowid, including within a batch.
		if e.At.IsZero() {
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
		rowid++
		return err
	}
	switch e.Kind {
	case core.EvMessage, core.EvSent:
		return add(e.Text, "assistant", "", "")
	case core.EvToolCompleted:
		body, role := toolSearchText(e.Tool)
		return add(body, role, "", "")
	case core.EvRequestResolved:
		if e.Request == nil || e.Request.Kind != core.RequestQuestion || e.Resolution == nil {
			return nil
		}
		lines := []string{}
		for _, q := range e.Request.Questions {
			if !q.Secret {
				lines = append(lines, q.Text+" "+e.Resolution.Answers[q.ID])
			}
		}
		role := "user"
		if e.Resolution.By != "" {
			role = "agent"
		}
		return add(strings.Join(lines, "\n"), role, "", e.Resolution.By)
	case core.EvInput:
		if e.Origin == core.OriginUser && e.AnswerTo == "" {
			var id core.MessageID
			if len(e.Markers) == 1 {
				id = e.Markers[0]
			}
			if err := add(e.Text, "user", id, ""); err != nil {
				return err
			}
		}
		for _, m := range e.Delivered {
			if m.Kind != "answer" && m.From != "lumi" && m.From != "" {
				if err := add(m.Text, "agent", m.ID, m.From); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Only index the command shown in the transcript or confirmed changes.
// Other tool titles can contain arbitrary arguments, including MCP inputs.
func toolSearchText(tool *core.ToolCall) (string, string) {
	if tool == nil || tool.Status == "denied" {
		return "", ""
	}
	switch tool.Name {
	case "commandExecution", "Bash", "PowerShell":
		if tool.Command != "" {
			return tool.Command, "command"
		}
		title := strings.TrimSpace(tool.Title)
		if label := strings.TrimSuffix(title, ":"); label != tool.Name && label != "Shell" {
			return title, "command"
		}
	case "fileChange", "Edit", "Write", "MultiEdit", "NotebookEdit":
		if tool.Status != "ok" {
			return "", ""
		}
		// One completion is one jump target, even for a multi-file patch.
		paths := make([]string, 0, len(tool.Changes))
		for _, change := range tool.Changes {
			path := change.Path
			if change.MoveTo != "" {
				path += " → " + change.MoveTo
			}
			paths = append(paths, path)
		}
		return strings.Join(paths, "\n"), "file"
	}
	return "", ""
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

// Segment contributes local events 1..Through to a conversation. Offset
// counts the inherited events that precede it in the visible timeline.
type Segment struct {
	Thread  core.ThreadID
	Through int64
	Offset  int64
}

func searchMatch(query string, scope []Segment) string {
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
	if len(scope) != 0 {
		// Intersect posting lists before reading the matching messages.
		threads := make([]string, len(scope))
		for i, source := range scope {
			threads[i] = quotePhrase(string(source.Thread))
		}
		match += " AND thread : (" + strings.Join(threads, " OR ") + ")"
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

func (d *DB) Search(ctx context.Context, query string, scope []Segment, cursor int64, limit int) (SearchPage, error) {
	page := SearchPage{Hits: []SearchHit{}}
	match := searchMatch(query, scope)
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
	if len(scope) != 0 {
		// Apply fork boundaries before LIMIT so a long continuation in
		// any source cannot hide a hit or create an empty cursor page.
		q += " AND seq <= CASE thread" + strings.Repeat(" WHEN ? THEN ?", len(scope)) + " ELSE 0 END"
		for _, source := range scope {
			args = append(args, source.Thread, source.Through)
		}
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
