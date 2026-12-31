package claude

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func mcpName(name string) string {
	return strings.Map(func(r rune) rune {
		if r == '-' || r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '_'
	}, name)
}

func (s *session) content(in core.Input) (any, error) {
	if in.Compact {
		return "/compact", nil
	}
	if len(in.Parts) == 0 {
		return in.Text, nil
	}
	var b strings.Builder
	var images []object
	afterChip := false
	for _, p := range in.Parts {
		var word string
		switch p.Kind {
		case core.PartText:
			if p.Text == "" {
				continue
			}
			first, _ := utf8.DecodeRuneInString(p.Text)
			if afterChip && !unicode.IsSpace(first) {
				b.WriteByte(' ')
			}
			afterChip = false
			b.WriteString(p.Text)
			continue
		case core.PartSkill:
			name := strings.TrimPrefix(p.Name, "/")
			if !slices.ContainsFunc(s.init.Commands, func(c slashCommand) bool { return c.skill() && c.Name == name }) {
				return nil, fmt.Errorf("unavailable skill /%s", name)
			}
			b.Reset()
			word = "/" + name
		case core.PartThread:
			word = p.ID
		case core.PartFile, core.PartDirectory:
			word = p.Path
			if strings.Contains(word, " ") {
				word = "\"" + word + "\""
			}
		case core.PartTool:
			word = "mcp__" + mcpName(p.Server) + "__" + p.Name
		case core.PartImage:
			data, err := os.ReadFile(p.Path)
			if err != nil {
				return nil, err
			}
			mt := http.DetectContentType(data)
			switch mt {
			case "image/png", "image/jpeg", "image/gif", "image/webp":
			default:
				return nil, fmt.Errorf("unsupported image format %s", mt)
			}
			images = append(images, object{"type": "image", "source": object{"type": "base64", "media_type": mt, "data": base64.StdEncoding.EncodeToString(data)}})
			continue
		}
		if last, _ := utf8.DecodeLastRuneInString(b.String()); b.Len() > 0 && !unicode.IsSpace(last) {
			b.WriteByte(' ')
		}
		b.WriteString(word)
		afterChip = true
	}
	if len(images) == 0 {
		return b.String(), nil
	}
	if b.Len() > 0 {
		images = append(images, object{"type": "text", "text": b.String()})
	}
	return images, nil
}
