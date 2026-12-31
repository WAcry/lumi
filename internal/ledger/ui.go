package ledger

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func (d *DB) Draft(thread core.ThreadID) (json.RawMessage, error) {
	return value(d.QueryRow("SELECT parts FROM drafts WHERE thread=?", thread), "[]")
}

func (d *DB) PutDraft(cmd string, thread core.ThreadID, parts json.RawMessage) error {
	return d.save(cmd, []byte(`{"result":true}`), "INSERT OR REPLACE INTO drafts VALUES(?,?)", thread, string(parts))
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
