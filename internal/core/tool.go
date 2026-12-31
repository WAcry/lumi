package core

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// ToolCall keeps the command and file changes distinct from stdout. Title
// is a short label for history, search results and thread_read.
type ToolCall struct {
	Name             string       `json:"name"`
	Title            string       `json:"title"`
	Status           string       `json:"status,omitempty"` // ok, error or denied
	Command          string       `json:"command,omitempty"`
	CommandTruncated bool         `json:"commandTruncated,omitempty"`
	ExitCode         *int         `json:"exitCode,omitempty"`
	Output           string       `json:"output,omitempty"`
	OutputTail       string       `json:"outputTail,omitempty"`
	Omitted          int          `json:"omitted,omitempty"`
	Changes          []FileChange `json:"changes,omitempty"`
}

type FileChange struct {
	Path      string `json:"path"`
	MoveTo    string `json:"moveTo,omitempty"`
	Kind      string `json:"kind"` // add, delete or update
	Added     int    `json:"added"`
	Removed   int    `json:"removed"`
	Diff      string `json:"diff,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// NewChange takes complete file contents for additions and removals, and
// unified hunks for edits. Use the reported snapshot, never the file on disk
// (it may have changed again by the time the UI opens the diff).
func NewChange(path, kind, moveTo, text string) FileChange {
	c := FileChange{Path: path, Kind: kind, MoveTo: moveTo}
	if text == "" {
		return c
	}
	if kind == "add" || kind == "delete" {
		n := strings.Count(strings.TrimSuffix(text, "\n"), "\n") + 1
		var lines strings.Builder
		prefix := byte('+')
		if kind == "add" {
			c.Added = n
			fmt.Fprintf(&lines, "@@ -0,0 +1,%d @@\n", n)
		} else {
			prefix = '-'
			c.Removed = n
			fmt.Fprintf(&lines, "@@ -1,%d +0,0 @@\n", n)
		}
		for line := range strings.SplitAfterSeq(text, "\n") {
			if line == "" {
				continue
			}
			lines.WriteByte(prefix)
			lines.WriteString(line)
		}
		c.Diff = lines.String()
		return c
	}
	c.Diff = text
	inHunk := false
	for line := range strings.SplitSeq(text, "\n") {
		switch {
		case strings.HasPrefix(line, "@@"):
			inHunk = true
		case inHunk && strings.HasPrefix(line, "+"):
			c.Added++
		case inHunk && strings.HasPrefix(line, "-"):
			c.Removed++
		}
	}
	return c
}

// Keep the invocation, early diagnostics and final result without letting
// one verbose process dominate the transcript. Count diff lines before
// clipping and share one budget across all files in a patch.
func (c *ToolCall) Preview() *ToolCall {
	const start, end = 8 << 10, 24 << 10
	if len(c.Output) > start+end {
		first := prefix(c.Output, start)
		i := len(c.Output) - end
		for !utf8.RuneStart(c.Output[i]) {
			i++
		}
		c.OutputTail, c.Omitted, c.Output = c.Output[i:], i-len(first), first
	}
	if len(c.Title) > 512 {
		c.Title = prefix(c.Title, 512) + "…"
	}
	if len(c.Command) > 16<<10 {
		c.Command = prefix(c.Command, 16<<10) + "…"
		c.CommandTruncated = true
	}
	room := 96 << 10
	for i := range c.Changes {
		file := &c.Changes[i]
		if len(file.Diff) > room {
			file.Diff, file.Truncated = prefix(file.Diff, room), true
		}
		room -= len(file.Diff)
	}
	return c
}

func prefix(text string, n int) string {
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return text[:n]
}
