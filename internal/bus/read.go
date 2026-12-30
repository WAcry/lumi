package bus

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Subscribe captures a consistent high-water mark and registers the live
// receiver under the commit lock. History can then be sent without that lock.
func (b *Bus) Subscribe(topic string, since *int64, register func()) (seq int64, snapshot bool, data Index, turn int, err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if topic != "index" {
		id, ok := strings.CutPrefix(topic, "thread/")
		t, found := b.state.Threads[ID(id)]
		if !ok || !found {
			return 0, false, Index{}, 0, errors.New("unknown topic")
		}
		turn = t.Turn
	}
	first, last, err := b.db.Bounds(topic)
	if err != nil {
		return 0, false, Index{}, 0, err
	}
	snapshot = since == nil || *since < first-1 || *since > last
	if snapshot && topic == "index" {
		data = index(b.state)
	}
	register()
	return last, snapshot, data, turn, nil
}

const truncated = "\n[Truncated at 8 KB. Read again for the rest, or read one item in full with mode=item.]"

func (b *Bus) Read(from, to ID, mode, item string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !can(b.state, from, to) {
		return "", errors.New("unknown or inaccessible thread")
	}
	t := b.state.Threads[to]
	topic := "thread/" + string(to)
	suffix := ""
	if t.State == ledger.Running || t.State == ledger.Starting {
		suffix = "\nThe thread is still running."
	}
	switch mode {
	case "status":
		return describe(b.state, t).Status, nil
	case "item", "last":
		var row *sql.Row
		if mode == "item" {
			if item == "" {
				return "", errors.New("item required")
			}
			row = b.db.QueryRow("SELECT data FROM events WHERE topic=? AND data->>'item'=? ORDER BY seq DESC LIMIT 1", topic, item)
		} else {
			row = b.db.QueryRow("SELECT data->>'text' FROM events WHERE topic=? AND data->>'kind' IN ('message','turn.completed') AND data->>'text' IS NOT NULL ORDER BY seq DESC LIMIT 1", topic)
		}
		var text string
		err := row.Scan(&text)
		if errors.Is(err, sql.ErrNoRows) {
			return "No matching item." + suffix, nil
		}
		return text + suffix, err
	case "", "new":
	default:
		return "", errors.New("mode must be status, last, new or item")
	}
	rows, err := b.db.Query(`SELECT seq,data FROM events WHERE topic=? AND seq>coalesce(
 (SELECT seq FROM cursors WHERE reader=? AND target=?),0) ORDER BY seq`, topic, from, to)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var buf strings.Builder
	var cursor int64
	for rows.Next() {
		var seq int64
		var data []byte
		var e core.Event
		if err = rows.Scan(&seq, &data); err != nil {
			return "", err
		}
		if err = json.Unmarshal(data, &e); err != nil {
			return "", err
		}
		var text string
		switch e.Kind {
		case core.EvMessage, core.EvInput:
			text = e.Text
		case core.EvToolStarted:
			if e.Tool != nil {
				text = e.Tool.Title
			}
		}
		if text != "" {
			if e.ItemID != "" {
				text = fmt.Sprintf("[%s] %s", e.ItemID, text)
			}
			if limit := 8192 - len(truncated) - len(suffix); buf.Len()+len(text)+1 > limit {
				if buf.Len() == 0 {
					text = text[:limit]
					for !utf8.ValidString(text) {
						text = text[:len(text)-1]
					}
					buf.WriteString(text)
					cursor = seq
				}
				buf.WriteString(truncated)
				break
			}
			buf.WriteString(text)
			buf.WriteByte('\n')
		}
		cursor = seq
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return "", err
	}
	if cursor > 0 {
		_, err = b.db.Exec("INSERT OR REPLACE INTO cursors VALUES(?,?,?)", from, to, cursor)
	}
	return strings.TrimSpace(buf.String()) + suffix, err
}
