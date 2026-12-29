package ledger

import (
	"database/sql"
	"encoding/json"
	"errors"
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

// Count every occurrence, including a second use while an earlier turn runs.
func updateBlobs(tx *sql.Tx, m *Message, added bool) error {
	for _, p := range m.Parts {
		if p.Kind != core.PartImage {
			continue
		}
		if added {
			if _, err := tx.Exec("UPDATE blobs SET refs=refs+1 WHERE path=?", p.Path); err != nil {
				return err
			}
		}
		if m.State == Settled {
			if _, err := tx.Exec("UPDATE blobs SET refs=refs-1,expires=? WHERE path=?", m.SettledAt.Add(7*24*time.Hour).Unix(), p.Path); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *DB) ExpiredBlobs(now time.Time) ([]string, error) {
	rows, err := d.Query("SELECT path FROM blobs WHERE refs=0 AND expires<=?", now.Unix())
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
	err := d.QueryRow(`SELECT coalesce(data->>'context_seq',0) FROM messages
		WHERE id=? AND recipient=? AND state IN ('in_context','settled')`, message, thread).Scan(&seq)
	if err == nil && seq == 0 {
		// Messages from phase 0 have no saved position.
		err = d.QueryRow(`SELECT seq FROM events WHERE topic=? AND data->>'kind'='input'
			AND EXISTS (SELECT 1 FROM json_each(data,'$.markers') WHERE value=?) ORDER BY seq LIMIT 1`,
			"thread/"+string(thread), message).Scan(&seq)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return 0, errors.New("message has not entered this thread")
	}
	return seq, err
}
