package ledger

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"math/bits"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// The index stores no text. Its rowid is the address of a passage, ordered
// by conversation and then by position, so that grouping and scoping never
// read a message: conversation (22 bits), event (31), passage (9), and whether
// it tells conversations apart. What the user said and which files changed
// does. What an agent said or ran on the way is often much the same.
const (
	passageBits  = 10
	positionBits = 31 + passageBits
	maxPassages  = 1 << (passageBits - 1)
)

func rowID(conversation, seq int64, n int, role string) int64 {
	id := conversation<<positionBits | seq<<passageBits | int64(n)<<1
	if role == "user" || role == "file" {
		id |= 1
	}
	return id
}

// A passage is a searchable piece of an event.
type passage struct {
	text, role string
	message    core.MessageID
	sender     core.ThreadID
}

func passages(e core.Event) (out []passage) {
	add := func(p passage) {
		if p.text != "" && len(out) < maxPassages {
			out = append(out, p)
		}
	}
	switch e.Kind {
	case core.EvMessage, core.EvSent:
		add(passage{text: e.Text, role: "assistant"})
	case core.EvToolCompleted:
		text, role := toolSearchText(e.Tool)
		add(passage{text: text, role: role})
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
		p := passage{text: strings.Join(lines, "\n"), role: "user"}
		if e.Resolution.By != "" {
			p.role, p.sender = "agent", e.Resolution.By
		}
		add(p)
	case core.EvInput:
		if e.Origin == core.OriginUser && e.AnswerTo == "" {
			p := passage{text: e.Text, role: "user"}
			if len(e.Markers) == 1 {
				p.message = e.Markers[0]
			}
			add(p)
		}
		for _, m := range e.Delivered {
			if m.Kind != "answer" && m.From != "lumi" && m.From != "" {
				add(passage{m.Text, "agent", m.ID, m.From})
			}
		}
	}
	return out
}

func indexEvent(tx *sql.Tx, record Record) error {
	thread, ok := strings.CutPrefix(record.Topic, "thread/")
	if !ok {
		return nil
	}
	var e core.Event
	if err := json.Unmarshal(record.Data, &e); err != nil {
		return err
	}
	found := passages(e)
	if len(found) == 0 {
		return nil
	}
	if _, err := tx.Exec("INSERT OR IGNORE INTO conversations(thread) VALUES(?)", thread); err != nil {
		return err
	}
	var conversation int64
	if err := tx.QueryRow("SELECT n FROM conversations WHERE thread=?", thread).Scan(&conversation); err != nil {
		return err
	}
	for n, p := range found {
		body, parts := searchColumns(p.text)
		if _, err := tx.Exec("INSERT INTO search(rowid,body,parts) VALUES(?,?,?)",
			rowID(conversation, record.Seq, n, p.role), body, parts); err != nil {
			return err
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

type SearchHit struct {
	Thread  core.ThreadID  `json:"thread"`
	Seq     int64          `json:"seq"`
	Message core.MessageID `json:"message,omitempty"`
	Role    string         `json:"role"`
	Sender  core.ThreadID  `json:"sender,omitempty"`
	At      time.Time      `json:"at"`
	Snippet string         `json:"snippet"`
}

func (d *DB) hit(ctx context.Context, thread core.ThreadID, rowid int64, terms []term) (SearchHit, error) {
	h := SearchHit{Thread: thread, Seq: rowid >> passageBits & (1<<(positionBits-passageBits) - 1)}
	var data []byte
	if err := d.QueryRowContext(ctx, "SELECT data FROM events WHERE topic=? AND seq=?", "thread/"+string(thread), h.Seq).Scan(&data); err != nil {
		return h, err
	}
	var e core.Event
	if err := json.Unmarshal(data, &e); err != nil {
		return h, err
	}
	found, n := passages(e), int(rowid>>1&(maxPassages-1))
	if n >= len(found) {
		return h, errors.New("the search index does not match the history")
	}
	p := found[n]
	h.Message, h.Role, h.Sender, h.At, h.Snippet = p.message, p.role, p.sender, e.At, snippet(p.text, terms)
	return h, nil
}

// How well the messages of a conversation match, from worst to best.
const (
	matchSpread = iota // the terms are in different messages
	matchNamed         // some are in its name or directory, the rest in messages
	matchNear          // one message has them all, but not every CJK term word for word
	matchAll           // one message has them all
	matchPhrase        // one message has them in a row, as typed
)

// Candidate is a conversation to rank, with what identifies it besides its
// messages.
type Candidate struct {
	ID       core.ThreadID
	Name     string
	Cwd      string
	Activity time.Time
	Archived bool
}

type Conversation struct {
	Score int       `json:"score"` // higher is better, comparable between machines
	Count int       `json:"count"` // matching messages
	Hit   SearchHit `json:"hit"`   // the best of them
}

type Conversations struct {
	// Set when the query only matched once its phrases were taken apart.
	Query         string         `json:"query,omitempty"`
	Conversations []Conversation `json:"conversations"`
	More          bool           `json:"more,omitempty"`
}

type ranked struct {
	*Candidate
	match, count int
	row          int64
}

func (r *ranked) score() int { return r.match<<1 | int(r.row&1) }

func (r *ranked) compare(o *ranked) int {
	if r.match == o.match && r.Archived != o.Archived {
		if r.Archived {
			return 1
		}
		return -1
	}
	return cmp.Or(o.score()-r.score(), o.Activity.Compare(r.Activity))
}

// improve keeps the better match, then the more telling one, then the newest.
func (r *ranked) improve(match int, row int64) {
	if r.row == 0 || match > r.match || match == r.match && cmp.Or(row&1-r.row&1, row-r.row) > 0 {
		r.match, r.row = match, row
	}
}

func all(terms []term, format func(term) string, operator string) string {
	parts := make([]string, len(terms))
	for i, t := range terms {
		parts[i] = format(t)
	}
	return strings.Join(parts, operator)
}

func exact(t term) string { return phrase(t) }

func (d *DB) ids(ctx context.Context, yield func(int64), query string, args ...any) error {
	rows, err := d.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return err
		}
		yield(id)
	}
	return rows.Err()
}

// Search ranks conversations by their messages. Every term has to be in one
// of them, or in the conversation's name or directory. A conversation that
// matches by name alone is left to the client, which knows more names.
func (d *DB) Search(ctx context.Context, query string, threads []Candidate, limit int) (Conversations, error) {
	query = beginning(query)
	page, err := d.search(ctx, query, threads, limit)
	if err != nil || len(page.Conversations) > 0 {
		return page, err
	}
	apart, err := d.takeApart(ctx, query, threads)
	if err != nil || apart == query {
		return page, err
	}
	apart = beginning(apart)
	page, err = d.search(ctx, apart, threads, limit)
	page.Query = apart
	for i := range page.Conversations {
		c := &page.Conversations[i]
		c.Score = min(c.Score, matchNear<<1|c.Score&1)
	}
	return page, err
}

// takeApart finds the words in a CJK phrase typed without spaces. The index
// is the dictionary: each word is the longest run of characters that some
// message or name contains.
func (d *DB) takeApart(ctx context.Context, query string, threads []Candidate) (string, error) {
	var words []string
	for _, field := range strings.Fields(query) {
		p := pieces(field)
		if len(p) < 4 || len(p) > 32 || !slices.ContainsFunc(p, func(p piece) bool { return p.cjk }) {
			words = append(words, field)
			continue
		}
		for from := 0; from < len(p); {
			to := from
			for to < len(p) {
				word := field[p[from].at:p[to].end]
				var known bool
				err := d.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM search WHERE search MATCH ?)",
					phrase(term{words: wordsOf(p[from : to+1])})).Scan(&known)
				if err != nil {
					return "", err
				}
				if !known && !slices.ContainsFunc(threads, func(c Candidate) bool { return strings.Contains(c.Name, word) }) {
					break
				}
				to++
			}
			if to == from {
				return query, nil
			}
			words = append(words, field[p[from].at:p[to-1].end])
			from = to
		}
	}
	return strings.Join(words, " "), nil
}

func (d *DB) search(ctx context.Context, query string, threads []Candidate, limit int) (Conversations, error) {
	page := Conversations{Conversations: []Conversation{}}
	terms := searchTerms(query)
	if len(terms) == 0 {
		return page, nil
	}
	if limit <= 0 {
		limit = 30
	}
	limit = min(limit, 100)
	known, err := d.conversations(ctx, threads)
	if err != nil {
		return page, err
	}

	// From the widest match to the narrowest. The widest counts messages.
	type arm struct {
		match int
		query string
	}
	arms := []arm{{matchAll, all(terms, exact, " AND ")}}
	if slices.ContainsFunc(terms, func(t term) bool { return t.near > 0 }) {
		arms = slices.Insert(arms, 0, arm{matchNear, all(terms, term.loose, " AND ")})
	}
	if len(terms) > 1 {
		arms = append(arms, arm{matchPhrase, phrase(terms...)})
	}
	found := map[int64]*ranked{}
	for i, a := range arms {
		// Rows arrive one conversation at a time.
		var current *ranked
		number := int64(-1)
		err := d.ids(ctx, func(row int64) {
			if n := row >> positionBits; n != number {
				number, current = n, found[n]
				if current == nil && known[n] != nil {
					current = &ranked{Candidate: known[n]}
					found[n] = current
				}
			}
			if current == nil {
				return
			}
			if i == 0 {
				current.count++
			}
			current.improve(a.match, row)
		}, "SELECT rowid FROM search WHERE search MATCH ?", a.query)
		if err != nil {
			return page, err
		}
		if len(found) == 0 {
			break
		}
	}
	results := slices.SortedFunc(maps.Values(found), (*ranked).compare)
	if len(terms) > 1 && len(results) <= limit {
		spread, err := d.spread(ctx, terms, known, found, limit+1-len(results))
		if err != nil {
			return page, err
		}
		results = append(results, spread...)
	}
	if page.More = len(results) > limit; page.More {
		results = results[:limit]
	}
	for _, r := range results {
		hit, err := d.hit(ctx, r.ID, r.row, terms)
		if err != nil {
			return page, err
		}
		page.Conversations = append(page.Conversations, Conversation{r.score(), r.count, hit})
	}
	return page, nil
}

func (d *DB) conversations(ctx context.Context, threads []Candidate) (map[int64]*Candidate, error) {
	byID := make(map[core.ThreadID]*Candidate, len(threads))
	for i := range threads {
		byID[threads[i].ID] = &threads[i]
	}
	known := make(map[int64]*Candidate, len(threads))
	rows, err := d.QueryContext(ctx, "SELECT n,thread FROM conversations")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n int64
		var thread core.ThreadID
		if err := rows.Scan(&n, &thread); err != nil {
			return nil, err
		}
		if c := byID[thread]; c != nil {
			known[n] = c
		}
	}
	return known, rows.Err()
}

// spread finds conversations that have every term, but in no single message.
func (d *DB) spread(ctx context.Context, terms []term, known map[int64]*Candidate, found map[int64]*ranked, limit int) ([]*ranked, error) {
	said := map[int64]uint{}
	for i, t := range terms {
		err := d.ids(ctx, func(n int64) { said[n] |= 1 << i },
			"SELECT DISTINCT rowid>>? FROM search WHERE search MATCH ?", positionBits, t.loose())
		if err != nil {
			return nil, err
		}
	}
	type partial struct {
		*ranked
		number int64
		named  uint
	}
	var results []partial
	for n, in := range said {
		c := known[n]
		if c == nil || found[n] != nil {
			continue
		}
		p := partial{&ranked{Candidate: c, match: matchSpread}, n, 0}
		name, path := pieces(c.Name), directory(c.Cwd)
		for i, t := range terms {
			if t.in(name) || strings.Contains(path, t.path) {
				p.named |= 1 << i
				p.match = matchNamed
			}
		}
		if in|p.named == 1<<len(terms)-1 {
			results = append(results, p)
		}
	}
	slices.SortFunc(results, func(a, b partial) int { return a.compare(b.ranked) })
	results = results[:min(len(results), limit)]
	out := make([]*ranked, len(results))
	for i, p := range results {
		// Show what its name doesn't already say.
		rows := map[int64]uint{}
		for i, t := range terms {
			err := d.ids(ctx, func(row int64) { rows[row] |= 1 << i }, "SELECT rowid FROM search WHERE search MATCH ? AND rowid BETWEEN ? AND ?",
				t.loose(), p.number<<positionBits, (p.number+1)<<positionBits-1)
			if err != nil {
				return nil, err
			}
		}
		p.count = len(rows)
		most := -1
		for row, terms := range rows {
			if n := bits.OnesCount(terms &^ p.named); n > most {
				most, p.row = n, row
			} else if n == most {
				p.improve(p.match, row)
			}
		}
		out[i] = p.ranked
	}
	return out, nil
}

type SearchPage struct {
	Hits   []SearchHit `json:"hits"`
	Count  int         `json:"count,omitempty"` // of all pages, on the first one
	Cursor int64       `json:"cursor,omitempty,string"`
}

// Segment contributes local events 1..Through to a conversation. Offset
// counts the inherited events that precede it in the visible timeline.
type Segment struct {
	Thread  core.ThreadID
	Through int64
	Offset  int64
}

// SearchThread lists the matching messages of one conversation and its
// inherited history, newest first. Without a message that has every term,
// it lists those with any. The cursor is a place in the timeline, and whether
// any will do in its lowest bit, as a message that has them all can arrive
// between two pages.
func (d *DB) SearchThread(ctx context.Context, query string, scope []Segment, cursor int64, limit int) (SearchPage, error) {
	page := SearchPage{Hits: []SearchHit{}}
	terms := searchTerms(beginning(query))
	if len(terms) == 0 {
		return page, nil
	}
	if limit <= 0 {
		limit = 30
	}
	limit = min(limit, 100)
	type source struct {
		thread          core.ThreadID
		from, to, shift int64 // shift turns a rowid into a place in the timeline
	}
	var sources []source
	for _, s := range scope {
		err := d.ids(ctx, func(n int64) {
			from := n << positionBits
			through := min(s.Through, 1<<(positionBits-passageBits)-1)
			sources = append(sources, source{s.Thread, from, from + (through+1)<<passageBits - 1, s.Offset<<passageBits - from})
		}, "SELECT n FROM conversations WHERE thread=?", s.Thread)
		if err != nil {
			return page, err
		}
	}
	count := func(match string) (total int, err error) {
		for _, s := range sources {
			var n int
			if err := d.QueryRowContext(ctx, "SELECT count(*) FROM search WHERE search MATCH ? AND rowid BETWEEN ? AND ?", match, s.from, s.to).Scan(&n); err != nil {
				return 0, err
			}
			total += n
		}
		return total, nil
	}
	matches := [2]string{all(terms, term.loose, " AND "), all(terms, term.loose, " OR ")}
	mode := cursor & 1
	if cursor == 0 {
		var err error
		if page.Count, err = count(matches[0]); err == nil && page.Count == 0 && len(terms) > 1 {
			mode = 1
			page.Count, err = count(matches[1])
		}
		if err != nil {
			return page, err
		}
	}
	for _, s := range sources {
		to := s.to
		if cursor > 0 {
			to = min(to, cursor>>1-s.shift-1)
		}
		var rows []int64
		if err := d.ids(ctx, func(row int64) { rows = append(rows, row) },
			"SELECT rowid FROM search WHERE search MATCH ? AND rowid BETWEEN ? AND ? ORDER BY rowid DESC LIMIT ?",
			matches[mode], s.from, to, limit+1-len(page.Hits)); err != nil {
			return page, err
		}
		for _, row := range rows {
			if len(page.Hits) == limit {
				return page, nil
			}
			hit, err := d.hit(ctx, s.thread, row, terms)
			if err != nil {
				return page, err
			}
			page.Hits = append(page.Hits, hit)
			page.Cursor = (row+s.shift)<<1 | mode
		}
	}
	page.Cursor = 0
	return page, nil
}
