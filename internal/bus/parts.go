package bus

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const MaxMessage = 256 << 10

// Titles use only the first plain-text line. Keep attachment paths and
// rendered skill instructions out of the conversation list.
func messageTitle(m Message, fallback string) string {
	text := m.Text
	if len(m.Parts) > 0 {
		text = ""
		for _, p := range m.Parts {
			if p.Kind == core.PartText && strings.TrimSpace(p.Text) != "" {
				text = p.Text
				break
			}
		}
	}
	first, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	if title := strings.Join(strings.Fields(first), " "); title != "" {
		return shorten(title, 56)
	}
	return fallback
}

func (b *Bus) message(c *change, from ID, text string, parts []core.Part, kind string) (Message, error) {
	m := Message{From: from, Text: text, Kind: kind}
	if parts != nil {
		if from != User || text != "" {
			return m, fmt.Errorf("supply either %s or parts for user input", kind)
		}
		m.Parts = slices.Clone(parts)
		var err error
		m.Text, err = b.render(c, m.Parts)
		if err != nil {
			return m, err
		}
		if len(ledger.JSON(m.Parts)) > MaxMessage {
			return m, errors.New("parts exceed 256 KiB")
		}
	}
	if len(m.Text) > MaxMessage {
		return m, errors.New("message exceeds 256 KiB; send a shorter message")
	}
	if strings.TrimSpace(m.Text) == "" {
		return m, fmt.Errorf("%s required", kind)
	}
	return m, nil
}

// Resolve images once, before storing the message. Redelivery only uses the
// persisted bindings, even if the adapter's capability list has since changed.
func (b *Bus) render(c *change, parts []core.Part) (string, error) {
	var text strings.Builder
	first := true
	for i := range parts {
		p := &parts[i]
		switch p.Kind {
		case core.PartText:
			text.WriteString(p.Text)
			if strings.TrimSpace(p.Text) == "" {
				continue
			}
		case core.PartThread:
			if _, ok := c.lookup(ID(p.ID)); !ok {
				return "", fmt.Errorf("unknown thread reference %q", p.ID)
			}
			text.WriteString(p.ID)
		case core.PartFile, core.PartDirectory:
			if !filepath.IsAbs(p.Path) {
				return "", errors.New("file path must be absolute")
			}
			if strings.Contains(p.Path, " ") {
				text.WriteString(`"` + p.Path + `"`)
			} else {
				text.WriteString(p.Path)
			}
		case core.PartSkill, core.PartCommand:
			if !first {
				return "", errors.New("only one skill or command is allowed, as the first nonblank part")
			}
			if strings.TrimSpace(p.Name) == "" {
				return "", fmt.Errorf("%s name required", p.Kind)
			}
			if p.Kind == core.PartSkill {
				text.WriteByte('$')
			} else {
				text.WriteByte('/')
			}
			text.WriteString(p.Name)
		case core.PartTool:
			if strings.TrimSpace(p.Server) == "" || strings.TrimSpace(p.Name) == "" {
				return "", errors.New("tool server and name required")
			}
			text.WriteString(p.Server + "/" + p.Name)
		case core.PartImage:
			path, err := b.db.BlobPath(p.ID, p.Path)
			if err != nil {
				return "", err
			}
			if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
				return "", errors.New("uploaded image file missing")
			}
			p.Path = path
			text.WriteString("[image: " + p.Name + "]")
		default:
			return "", fmt.Errorf("unknown part kind %q", p.Kind)
		}
		first = false
	}
	return text.String(), nil
}
