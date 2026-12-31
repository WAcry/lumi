package bus

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// The ledger holds complete messages. Keep just enough of the currently
// streaming answer for a side question, without storing transient deltas.
type partialAnswer struct {
	item string
	text []byte
}

func (p *partialAnswer) append(e core.Event) {
	if p.item != e.ItemID || e.Offset == 0 {
		p.item, p.text = e.ItemID, p.text[:0]
	}
	const limit = 2048
	if len(p.text) < limit {
		part := e.Text[:min(limit-len(p.text), len(e.Text))]
		for len(part) > 0 && !utf8.ValidString(part) {
			part = part[:len(part)-1]
		}
		p.text = append(p.text, part...)
	}
}

// Preserve Claude's handling of a typed slash line, including its
// arguments. Save the intro for the next question. A path or a structured
// skill can still carry context.
func sideQuestion(t *Thread, m *Message) bool {
	if t.PendingIntro == nil || m.Kind != "message" {
		return false
	}
	if t.Harness != core.HarnessClaude || len(m.Parts) > 0 && m.Parts[0].Kind != core.PartText {
		return true
	}
	word, slash := strings.CutPrefix(m.Text, "/")
	if i := strings.IndexAny(word, " \t\r\n"); i >= 0 {
		word = word[:i]
	}
	return !slash || strings.ContainsAny(word, `/\`)
}

const sideBudget = 8000

// Freeze the latest visible activity in the same transaction that queues
// the first question. Explicit historical forks never enter this path.
func (b *Bus) sideContext(f *ledger.Fork) (string, error) {
	topic := "thread/" + string(f.Source)
	_, end, err := b.db.Bounds(topic)
	if err != nil {
		return "", err
	}
	// Bound the index reads even if the user left the composer open for
	// days. Keep the original task and the most recent progress.
	rows, err := b.db.After(topic, f.Through, 80)
	if err != nil {
		return "", err
	}
	if len(rows) > 0 && rows[len(rows)-1].Seq < end {
		tail, err := b.db.Before(topic, end+1, 160)
		if err != nil {
			return "", err
		}
		for i := len(tail) - 1; i >= 0; i-- {
			if tail[i].Seq > rows[len(rows)-1].Seq {
				rows = append(rows, tail[i])
			}
		}
	}

	var notes sideNotes
	var last string
	for _, row := range rows {
		var e core.Event
		if err := json.Unmarshal(row.Data, &e); err != nil {
			return "", err
		}
		switch e.Kind {
		case core.EvInput:
			if e.Origin == core.OriginUser && e.AnswerTo == "" {
				notes.add(intent, "User", e.Text)
			}
			for _, msg := range e.Delivered {
				if msg.From == lumi || msg.From == "" {
					continue
				}
				switch msg.Kind {
				case "task":
					notes.add(intent, "Task from "+string(msg.From), msg.Text)
				case "reply", "message":
					notes.add(progressNote, "Received from "+string(msg.From), msg.Text)
				}
			}
		case core.EvMessage:
			notes.add(progressNote, "Assistant", e.Text)
			last = e.Text
		case core.EvTurnCompleted:
			if e.Text != last {
				notes.add(progressNote, "Assistant", e.Text)
			}
			last = ""
		case core.EvRequestResolved:
			if q, r := e.Request, e.Resolution; q != nil && r != nil && q.Kind == core.RequestQuestion {
				for _, f := range q.Questions {
					if answer := r.Answers[f.ID]; !f.Secret && answer != "" {
						notes.add(intent, "Decision", f.Text+" — "+answer)
					}
				}
			}
		case core.EvToolCompleted:
			if t := e.Tool; t != nil {
				if len(t.Changes) > 0 && t.Status == "ok" {
					for _, file := range t.Changes[:min(4, len(t.Changes))] {
						notes.add(progressNote, file.Kind, file.Path)
					}
				} else {
					notes.add(toolNote, "Tool "+t.Status, t.Title)
				}
			}
		}
	}
	if l := b.live[f.Source]; l != nil {
		notes.add(progressNote, "Assistant (in progress)", string(l.partial.text))
	}
	lead := fmt.Sprintf("This is a side chat of %s. Answer the user's question here. The main thread may still be working in the same directory. Leave its task to it. Use thread_read for more context.", f.Source)
	if activity := notes.render(); activity != "" {
		lead += "\nRecent activity since the fork (reference only):\n" + activity
	}
	return "<lumi-side-chat>\n" + lead + "\n</lumi-side-chat>\n\n", nil
}

const (
	intent = iota
	progressNote
	toolNote
)

type sideNote struct {
	priority int
	line     string
}
type sideNotes []sideNote

var sideEscapes = strings.NewReplacer("<", "＜", ">", "＞", "@", "＠", "$", "＄")

func (notes *sideNotes) add(priority int, label, text string) {
	limit := []int{960, 480, 180}[priority]
	if len(*notes) == 0 && priority == intent {
		limit = 1600
	}
	snippet := shorten(text, limit)
	line := strings.Join(strings.Fields(snippet), " ")
	if line == "" {
		return
	}
	if len(snippet) < len(text) {
		line += "…"
	}
	// Delimit excerpts and avoid creating native mentions or skill calls.
	line = sideEscapes.Replace(line)
	*notes = append(*notes, sideNote{priority, label + ": " + line})
}
func (notes sideNotes) render() string {
	var out []string
	room := sideBudget
	// Keep the task even after a long burst of follow-up decisions.
	first := slices.IndexFunc(notes, func(n sideNote) bool { return n.priority == intent })
	if first >= 0 {
		room -= utf8.RuneCountInString(notes[first].line) + 1
	}
	for priority := intent; priority <= toolNote; priority++ {
		for i := len(notes) - 1; i >= 0; i-- {
			n := &notes[i]
			if i == first || n.priority != priority {
				continue
			}
			size := utf8.RuneCountInString(n.line) + 1
			if size <= room {
				room -= size
			} else {
				n.line = ""
			}
		}
	}
	for _, n := range notes {
		if n.line != "" {
			out = append(out, n.line)
		}
	}
	return strings.Join(out, "\n")
}

// Receipt matching uses message IDs. ack restores the original user text
// and parts so the context does not become a second copy in history.
func attachSideContext(in *core.Input, context string) {
	in.Text = context + in.Text
	if len(in.Parts) == 0 {
		return
	}
	// Claude consumes a skill as a leading slash invocation.
	pos := 0
	if i := slices.IndexFunc(in.Parts, func(p core.Part) bool { return p.Kind == core.PartSkill }); i >= 0 {
		pos = i + 1
		context = "\n" + context
	}
	in.Parts = slices.Insert(in.Parts, pos, core.Part{Kind: core.PartText, Text: context})
}
