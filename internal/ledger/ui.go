package ledger

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type Draft struct {
	Version string          `json:"version"`
	Parts   json.RawMessage `json:"parts"`
}

// DraftThreads uses the (thread, version) index. Neither competing
// revisions nor large attachments should make the idle sweep read bodies.
func (d *DB) DraftThreads() ([]core.ThreadID, error) {
	rows, err := d.Query("SELECT DISTINCT thread FROM drafts")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []core.ThreadID
	for rows.Next() {
		var id core.ThreadID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// Prefer this device's copy after a concurrent edit. Otherwise a draft
// follows the user to whichever device opens the thread next.
func (d *DB) Draft(thread core.ThreadID, device string) (Draft, error) {
	var draft Draft
	var parts []byte
	err := d.QueryRow(`SELECT version,parts FROM drafts WHERE thread=?
        ORDER BY device=? DESC,rowid DESC LIMIT 1`, thread, device).Scan(&draft.Version, &parts)
	draft.Parts = parts
	if errors.Is(err, sql.ErrNoRows) {
		return Draft{Parts: json.RawMessage("[]")}, nil
	}
	return draft, err
}

// Only replace the revision the editor actually read. If another device
// saved first, a new edit branches and clearing the old revision is a no-op.
// The command id doubles as the new version, also on a reconnect replay.
func (d *DB) PutDraft(cmd string, thread core.ThreadID, device string, draft Draft) (string, error) {
	tx, err := d.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	// Editors can reconnect under another device name, and separate
	// connections can share a name. Retain only the command id so even
	// a consumed revision stays idempotent after the reply cache expires.
	receipt, err := tx.Exec(`INSERT INTO draft_receipts(command) VALUES(?) ON CONFLICT DO NOTHING`, cmd)
	if err != nil {
		return "", err
	}
	fresh, err := receipt.RowsAffected()
	if err != nil {
		return "", err
	}
	version := ""
	if len(draft.Parts) > 2 && len(bytes.TrimSpace(draft.Parts[1:len(draft.Parts)-1])) > 0 {
		version = cmd
	}
	if fresh > 0 {
		if draft.Version != "" {
			if _, err = tx.Exec("DELETE FROM drafts WHERE thread=? AND version=?", thread, draft.Version); err != nil {
				return "", err
			}
		}
		if version != "" {
			if _, err = tx.Exec("INSERT INTO drafts(thread,version,device,parts) VALUES(?,?,?,?)", thread, version, device, string(draft.Parts)); err != nil {
				return "", err
			}
		}
	}
	if err = storeCommand(tx, cmd, JSON(map[string]string{"result": version})); err != nil {
		return "", err
	}
	return version, tx.Commit()
}

func (d *DB) Pref(device, key string) (json.RawMessage, error) {
	return value(d.QueryRow("SELECT value FROM prefs WHERE device=? AND key=?", device, key), "null")
}

func (d *DB) PutPref(cmd, device, key string, data json.RawMessage) error {
	return d.save(cmd, []byte(`{"result":true}`), "INSERT OR REPLACE INTO prefs VALUES(?,?,?)", device, key, string(data))
}

func value(row *sql.Row, fallback string) (json.RawMessage, error) {
	var data []byte
	err := row.Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return json.RawMessage(fallback), nil
	}
	return data, err
}

type Blob struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

func (d *DB) PutBlob(cmd string, blob Blob) error {
	return d.save(cmd, JSON(map[string]Blob{"result": blob}),
		"INSERT INTO blobs(id,path,expires) VALUES(?,?,?)", blob.ID, blob.Path, time.Now().Add(24*time.Hour).Unix())
}

func (d *DB) BlobPath(id, path string) (string, error) {
	var stored string
	err := d.QueryRow("SELECT path FROM blobs WHERE (id=? OR (?='' AND path=?))", id, id, path).Scan(&stored)
	if errors.Is(err, sql.ErrNoRows) || err == nil && path != "" && path != stored {
		return "", errors.New("image must reference a blob uploaded to this machine")
	}
	return stored, err
}

// Message history is durable. A completed turn, an archive or a fork can
// still point at the original attachment, including through an edit draft.
func retainImages(tx *sql.Tx, parts []core.Part) error {
	for _, p := range parts {
		if p.Kind == core.PartImage {
			if _, err := tx.Exec("UPDATE blobs SET expires=NULL WHERE path=?", p.Path); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *DB) ExpiredBlobs(now time.Time) ([]string, error) {
	// Unsent drafts can be edited or discarded. Only their current images
	// need protection. Remote new-thread drafts mirror just their IDs here.
	rows, err := d.Query(`WITH saved(parts) AS (
		SELECT parts FROM drafts
		UNION ALL SELECT value->'parts' FROM prefs WHERE key IN ('composer.new','composer.uploads')
			OR key GLOB 'composer.new:*' OR key GLOB 'composer.uploads:*'
	), images AS MATERIALIZED (
		SELECT p.value->>'id' AS id, p.value->>'path' AS path
		FROM saved, json_each(saved.parts) p WHERE p.type='object' AND p.value->>'kind'='image'
	)
	SELECT b.path FROM blobs b WHERE b.expires<=?
	AND NOT EXISTS (SELECT 1 FROM images i WHERE i.id=b.id OR i.path=b.path)`, now.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	return paths, rows.Err()
}

// Match the user bubbles in the transcript, including failed sends and
// image-only prompts. Question receipts and other threads' tasks are separate.
const userMessageFilter = `data->>'origin'='user' AND (
	(data->>'kind'='input' AND coalesce(data->>'answerTo','')='') OR
	(data->>'kind'='notice' AND coalesce(data->>'error','')!=''))`

// UserMessage finds the nearest prompt across a fork's pinned segments.
// Both the exclusive cursor and the result use visible timeline coordinates.
func (d *DB) UserMessage(ctx context.Context, scope []Segment, seq int64, next bool) (int64, error) {
	order := " DESC"
	if next {
		order = " ASC"
	}
	for i, src := range scope {
		// History lists the local thread first, then its ancestors.
		if next {
			src = scope[len(scope)-1-i]
		}
		first, last := int64(1), src.Through
		if next {
			if seq >= src.Offset+last {
				continue
			}
			first = max(first, seq-src.Offset+1)
		} else {
			last = min(last, seq-src.Offset-1)
		}
		if first > last {
			continue
		}
		var hit int64
		err := d.QueryRowContext(ctx, `SELECT seq FROM events WHERE topic=? AND seq BETWEEN ? AND ? AND `+userMessageFilter+` ORDER BY seq`+order+` LIMIT 1`,
			"thread/"+string(src.Thread), first, last).Scan(&hit)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return 0, err
		}
		return src.Offset + hit, nil
	}
	return 0, nil
}

func (d *DB) ContextSeq(thread core.ThreadID, message core.MessageID) (int64, error) {
	var seq int64
	err := d.QueryRow(`SELECT data->>'context_seq' FROM messages
		WHERE id=? AND recipient=? AND state IN ('in_context','settled') AND data->>'context_seq'>0`, message, thread).Scan(&seq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, errors.New("message has not entered this thread")
	}
	return seq, err
}

// RequestSeq finds the most recent card for a request, even if the answer
// was recorded many pages after the original question.
func (d *DB) RequestSeq(thread core.ThreadID, key string) (int64, error) {
	id, ok := strings.CutPrefix(key, string(thread)+"/")
	if !ok || id == "" {
		return 0, errors.New("invalid request for this thread")
	}
	var seq int64
	err := d.QueryRow(`SELECT seq FROM events WHERE topic=? AND data->>'$.request.id'=?
        AND data->>'kind' IN ('request','request.resolved')
        AND (data->>'kind'='request' OR data->'resolution' IS NOT NULL)
        ORDER BY seq DESC LIMIT 1`, "thread/"+string(thread), id).Scan(&seq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, errors.New("request not found in this thread")
	}
	return seq, err
}
