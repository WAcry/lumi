package claude

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"

	"github.com/WAcry/lumi/internal/core"
)

type receipt struct {
	UUID    string           `json:"uuid"`
	Markers []core.MessageID `json:"markers"`
}

// Write ahead of stdin. A UUID identifies a batch even if the CLI rewrites
// its content (e.g. a slash command or a skill expansion).
func (s *session) record(id string, markers []core.MessageID) error {
	if len(markers) == 0 {
		return nil
	}
	f, err := os.OpenFile(filepath.Join(s.spec.StateDir, "inputs.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := json.NewEncoder(f).Encode(receipt{id, markers}); err != nil {
		return err
	}
	return f.Sync()
}

// A partial receipt never reached stdin. Remove it before the next append.
func trimReceipts(dir string) error {
	if dir == "" {
		return nil
	}
	f, err := os.OpenFile(filepath.Join(dir, "inputs.jsonl"), os.O_RDWR, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	end, err := f.Seek(0, io.SeekEnd)
	if err != nil {
		return err
	}
	var buf [4096]byte
	pos := end
	for pos > 0 {
		n := min(pos, int64(len(buf)))
		pos -= n
		if _, err := f.ReadAt(buf[:n], pos); err != nil {
			return err
		}
		if i := bytes.LastIndexByte(buf[:n], '\n'); i >= 0 {
			pos += int64(i + 1)
			break
		}
	}
	if pos < end {
		return f.Truncate(pos)
	}
	return nil
}

// As in the SDK's session lookup by ID, use the exact session filename
// across project directories. This also covers worktrees and hashed long paths.
func (s *session) Contains(ctx context.Context, marker core.MessageID) (bool, error) {
	f, err := os.Open(filepath.Join(s.spec.StateDir, "inputs.jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	rd := bufio.NewReader(f)
	var ids []string
	for {
		line, err := rd.ReadBytes('\n')
		if err == io.EOF {
			break
		}
		if err != nil {
			return false, err
		}
		var r receipt
		if err := json.Unmarshal(line, &r); err != nil {
			return false, err
		}
		if slices.Contains(r.Markers, marker) {
			ids = append(ids, r.UUID)
		}
	}
	if len(ids) == 0 {
		return false, nil
	}
	path, err := s.transcript()
	if err != nil || path == "" {
		return false, err
	}
	file, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer file.Close()
	rd = bufio.NewReader(file)
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		line, err := rd.ReadBytes('\n')
		var entry struct {
			Type, UUID string
			Attachment struct {
				Type   string
				Source string `json:"source_uuid"`
			}
		}
		// A mid-turn steer is attached beside a tool result. The
		// queue-operation record alone does not demonstrate delivery.
		if json.Unmarshal(line, &entry) == nil && ((entry.Type == "user" && slices.Contains(ids, entry.UUID)) ||
			(entry.Type == "attachment" && entry.Attachment.Type == "queued_command" && slices.Contains(ids, entry.Attachment.Source))) {
			return true, nil
		}
		if err == io.EOF {
			return false, nil
		}
		if err != nil {
			return false, err
		}
	}
}

// Look up the exact session file rather than guessing the cwd slug.
func (s *session) transcript() (string, error) {
	dirs, err := os.ReadDir(s.projects)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	for _, dir := range dirs {
		if !dir.IsDir() {
			continue
		}
		path := filepath.Join(s.projects, dir.Name(), s.NativeID()+".jsonl")
		if _, err := os.Stat(path); err == nil {
			return path, nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	return "", nil
}
