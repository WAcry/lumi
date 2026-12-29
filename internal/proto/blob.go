package proto

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/WAcry/lumi/internal/ledger"
)

const BlobChannel uint32 = 0xffffffff
const maxBlob = 20 << 20

type upload struct {
	Name   string `json:"name"`
	Size   int    `json:"size"`
	SHA256 string `json:"sha256"`
	cmd    Packet
}

func (p *peer) beginBlob(m Packet) {
	u := &upload{cmd: m}
	var problem string
	switch {
	case m.ID == "":
		problem = "command id required"
	case p.upload != nil:
		problem = "another upload is in progress"
	case json.Unmarshal(m.Args, u) != nil || u.Size <= 0 || u.Size > maxBlob:
		problem = "image size must be 1 byte to 20 MiB"
	case len(u.SHA256) != 64:
		problem = "image sha256 required"
	default:
		p.upload = u
		return
	}
	p.respond(m.ID, response{Error: &Error{"command", problem, "lumid"}})
}

// The connection reader owns the single upload. Disconnection drops partial
// bytes. Only a complete payload enters the normal command deduplication path.
func (p *peer) receiveBlob(ctx context.Context, data []byte) {
	u := p.upload
	if u == nil {
		return
	}
	if len(data) > u.Size-len(u.cmd.blob) {
		p.upload = nil
		p.respond(u.cmd.ID, response{Error: &Error{"command", "image exceeds declared size", "lumid"}})
		return
	}
	u.cmd.blob = append(u.cmd.blob, data...)
	if len(u.cmd.blob) == u.Size {
		p.upload = nil
		p.command(ctx, u.cmd)
	}
}

func (p *peer) storeBlob(m Packet) (ledger.Blob, error) {
	var u upload
	var blob ledger.Blob
	if err := json.Unmarshal(m.Args, &u); err != nil {
		return blob, err
	}
	sum := sha256.Sum256(m.blob)
	if !strings.EqualFold(hex.EncodeToString(sum[:]), u.SHA256) {
		return blob, errors.New("image sha256 mismatch")
	}
	ext := filepath.Ext(u.Name)
	types := map[string]string{".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
	if types[strings.ToLower(ext)] != http.DetectContentType(m.blob) {
		return blob, errors.New("expected PNG, JPEG, GIF or WebP with matching extension")
	}
	db := p.server.DB
	dir, err := filepath.Abs(db.BlobDir)
	if err != nil {
		return blob, err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return blob, err
	}
	blob.ID = "blob_" + rand.Text()
	blob.Path = filepath.Join(dir, blob.ID+ext)
	if err = os.WriteFile(blob.Path, m.blob, 0600); err == nil {
		err = p.server.Bus.Persist(func(db *ledger.DB) error {
			return db.PutBlob(m.ID, blob)
		})
	}
	if err != nil {
		os.Remove(blob.Path)
	}
	return blob, err
}
