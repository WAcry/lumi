package claude

import (
	"bufio"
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

func projectsDir(env []string) string {
	home := getenv(env, "CLAUDE_CONFIG_DIR")
	if home == "" {
		user, _ := os.UserHomeDir()
		home = filepath.Join(user, ".claude")
	}
	return filepath.Join(home, "projects")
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
	dec := json.NewDecoder(f)
	var ids []string
	for {
		var r receipt
		if err := dec.Decode(&r); err == io.EOF {
			break
		} else if err != nil {
			return false, err
		}
		if slices.Contains(r.Markers, marker) {
			ids = append(ids, r.UUID)
		}
	}
	if len(ids) == 0 {
		return false, nil
	}
	dirs, err := os.ReadDir(s.projects)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, dir := range dirs {
		if !dir.IsDir() {
			continue
		}
		file, err := os.Open(filepath.Join(s.projects, dir.Name(), s.NativeID()+".jsonl"))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		defer file.Close()
		rd := bufio.NewReader(file)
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
	return false, nil
}
