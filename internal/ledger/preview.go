package ledger

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

type ThreadPreview struct {
	User      string `json:"user,omitempty"`
	Assistant string `json:"assistant,omitempty"`
	Activity  string `json:"activity,omitempty"`
}

// Preview shows the latest prompt and what came after it. Limit the scan
// itself, including skipped events, and only bring short, visible fields out
// of SQLite.
func (d *DB) Preview(ctx context.Context, thread core.ThreadID) (ThreadPreview, error) {
	const promptLimit, assistantLimit = 400, 1600
	topic := "thread/" + string(thread)
	// A reply must not show under the prompt before its own.
	tx, err := d.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return ThreadPreview{}, err
	}
	defer tx.Rollback()
	var p ThreadPreview
	var start int64
	// A long turn can be thousands of events away from its prompt.
	err = tx.QueryRowContext(ctx, `SELECT seq, text FROM (SELECT seq, substr(CASE data->>'origin'
			WHEN 'user' THEN CASE WHEN data->>'answerTo' IS NULL THEN coalesce(data->>'text','') END
			WHEN 'agent' THEN (
				SELECT value->>'text' FROM json_each(data,'$.delivered')
				WHERE value->>'kind'='task' AND value->>'from' NOT IN ('','lumi')
				ORDER BY key DESC LIMIT 1)
		END,1,?) AS text FROM events WHERE topic=? AND data->>'kind'='input' ORDER BY seq DESC)
		WHERE text IS NOT NULL LIMIT 1`, promptLimit+1, topic).Scan(&start, &p.User)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return ThreadPreview{}, err
	}
	p.User = previewText(p.User, promptLimit)
	rows, err := tx.QueryContext(ctx, `SELECT octet_length(data), data->>'kind',
		substr(CASE
			WHEN data->>'kind'='message' THEN data->>'text'
			WHEN data->>'kind' IN ('tool.started','tool.completed') THEN CASE
				-- Claude MCP titles can include arbitrary arguments.
				WHEN data->>'$.tool.status'='denied' OR data->>'$.tool.name' GLOB 'mcp__*'
					THEN data->>'$.tool.name'
				ELSE coalesce(nullif(data->>'$.tool.title',''),data->>'$.tool.name')
			END
		END,1,?),
		CASE WHEN data->>'kind'='tool.completed' AND data->>'$.tool.status'='ok' THEN
			substr(coalesce(data->>'$.tool.changes[0].moveTo',data->>'$.tool.changes[0].path'),-256)
		END
		FROM events WHERE topic=? AND seq>? ORDER BY seq DESC LIMIT 160`, assistantLimit+1, topic, start)
	if err != nil {
		return ThreadPreview{}, err
	}
	defer rows.Close()
	remaining := 4 << 20
	for remaining > 0 && rows.Next() {
		var size int
		var kind core.EventKind
		var text, file sql.NullString
		if err := rows.Scan(&size, &kind, &text, &file); err != nil {
			return ThreadPreview{}, err
		}
		remaining -= size
		switch kind {
		case core.EvMessage:
			if p.Assistant == "" {
				p.Assistant = previewText(text.String, assistantLimit)
			}
		case core.EvToolStarted, core.EvToolCompleted:
			if p.Assistant == "" && p.Activity == "" {
				title := text.String
				if path := file.String; path != "" {
					title = path[strings.LastIndexAny(path, `/\`)+1:]
				}
				p.Activity = previewText(title, 120)
			}
		}
	}
	return p, rows.Err()
}

func previewText(text string, limit int) string {
	text = strings.TrimSpace(text)
	if r := []rune(text); len(r) > limit {
		return string(r[:limit-1]) + "…"
	}
	return text
}
