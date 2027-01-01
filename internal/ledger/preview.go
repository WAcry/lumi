package ledger

import (
	"context"
	"database/sql"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

type ThreadPreview struct {
	User      string `json:"user,omitempty"`
	Assistant string `json:"assistant,omitempty"`
	Activity  string `json:"activity,omitempty"`
}

// Preview walks the local topic backwards. Limit the scan itself, including
// skipped events, and only bring short, visible fields out of SQLite.
func (d *DB) Preview(ctx context.Context, thread core.ThreadID) (ThreadPreview, error) {
	const assistantLimit = 1600
	rows, err := d.QueryContext(ctx, `SELECT octet_length(data), data->>'kind',
		substr(CASE
			WHEN data->>'kind'='input' AND data->>'origin'='user' AND data->>'answerTo' IS NULL
				THEN coalesce(data->>'text','')
			WHEN data->>'kind'='input' AND data->>'origin'='agent' THEN (
				SELECT value->>'text' FROM json_each(data,'$.delivered')
				WHERE value->>'kind'='task' AND value->>'from' NOT IN ('','lumi')
				ORDER BY key DESC LIMIT 1)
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
		FROM events WHERE topic=? ORDER BY seq DESC LIMIT 160`, assistantLimit+1, "thread/"+string(thread))
	if err != nil {
		return ThreadPreview{}, err
	}
	defer rows.Close()
	var p ThreadPreview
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
		case core.EvInput:
			// An image-only prompt also starts a new exchange. Never pair
			// it with an answer or tool call from before its delivery.
			if text.Valid {
				p.User = previewText(text.String, 400)
				return p, nil
			}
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
