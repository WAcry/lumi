package claude

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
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

// Only explicit parts can trigger a slash command or native file expansion.
// Keep the kernel's rendering for EvInput, including for a PTY submission.
func delivery(in core.Input) (*call, error) {
	c := &call{input: in, Args: map[string]any{"text": in.Text}}
	if in.Steer {
		c.Args["wait"] = false
	}
	if in.Origin != core.OriginUser {
		return c, nil
	}
	c.Args["asUser"] = true
	var b strings.Builder
	native := false
	afterChip := false
	for _, part := range in.Parts {
		var word string
		switch part.Kind {
		case core.PartText:
			if part.Text == "" {
				continue
			}
			if first, _ := utf8.DecodeRuneInString(part.Text); afterChip && !unicode.IsSpace(first) {
				b.WriteByte(' ')
			}
			afterChip = false
			b.WriteString(part.Text)
			continue
		case core.PartThread:
			word = part.ID
		case core.PartCommand, core.PartSkill:
			c.Command = strings.TrimPrefix(part.Name, "/")
			if c.Command == "" || strings.ContainsAny(c.Command, " \t\r\n\x1b") {
				return nil, errors.New("invalid Claude Code command")
			}
			if part.Kind == core.PartCommand && terminalCommand(c.Command) {
				return nil, fmt.Errorf("open the Claude Code terminal for /%s", c.Command)
			}
			native = true
			continue
		case core.PartTool:
			native = true
			word = "mcp__" + mcpName(part.Server) + "__" + part.Name
		case core.PartFile, core.PartDirectory, core.PartImage:
			native = true
			c.pasting = true
			if part.Path == "" || strings.ContainsAny(part.Path, "\"\r\n\x1b") {
				return nil, errors.New("invalid Claude Code attachment path")
			}
			word = "@" + part.Path
			if strings.IndexFunc(part.Path, unicode.IsSpace) >= 0 {
				word = "@\"" + part.Path + "\""
			}
		}
		if last, _ := utf8.DecodeLastRuneInString(b.String()); b.Len() != 0 && !unicode.IsSpace(last) {
			b.WriteByte(' ')
		}
		b.WriteString(word)
		afterChip = true
	}
	if native {
		text := strings.TrimSpace(b.String())
		// Commands can't be steered. With attachments the entire explicit
		// command must enter via the composer so that @ mentions expand.
		if c.Command != "" || c.pasting {
			c.input.Steer = false
			delete(c.Args, "wait")
		}
		if c.pasting {
			if c.Command != "" {
				text = "/" + c.Command + " " + text
			} else if strings.HasPrefix(text, "/") || strings.HasPrefix(text, "!") {
				return nil, errors.New("attachment text cannot start a terminal command")
			}
			if strings.ContainsRune(text, 27) {
				return nil, errors.New("cannot paste escape characters")
			}
		}
		c.Args["text"] = text
	}
	return c, nil
}

func (c *call) matches(e modEvent) bool {
	text := c.Args["text"].(string)
	if c.Command != "" {
		// /compact first stores the literal prompt with plugin origin.
		// Its later XML envelope is unclassified, after the summary.
		if e.Door == "prompt" && !e.Meta {
			if c.pasting {
				return e.Text == text
			}
			return e.Text == strings.TrimSpace("/"+c.Command+" "+text)
		}
		if e.Door != "command" || e.Meta {
			return false
		}
		if !strings.Contains(e.Text, "<command-name>/"+c.Command+"</command-name>") {
			return false
		}
		if c.pasting {
			text = strings.TrimSpace(strings.TrimPrefix(text, "/"+c.Command))
		}
		return strings.Contains(e.Text, "<command-args>"+text+"</command-args>") ||
			(text == "" && !strings.Contains(e.Text, "<command-args>"))
	}
	if c.pasting {
		return strings.TrimSpace(e.Text) == strings.TrimSpace(text)
	}
	return strings.Contains(e.Text, strings.TrimSpace(text))
}

// No native message ID can be supplied to command.run or PTY Enter.
// A pending receipt is deliberately ambiguous: never execute it again on
// recovery. A confirmed receipt is written only after session.append.
func (s *session) receipt(id core.MessageID) string {
	return filepath.Join(s.spec.StateDir, fmt.Sprintf("claude-input-%x", string(id)))
}

func (s *session) remember(c *call, state string) error {
	if c.Args == nil || c.Command == "" && !c.pasting {
		return nil
	}
	for _, id := range c.input.Markers {
		if err := os.WriteFile(s.receipt(id), []byte(state), 0600); err != nil {
			return err
		}
	}
	return nil
}
