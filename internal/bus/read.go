package bus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Subscribe captures a consistent high-water mark and registers the live
// receiver under the commit lock. History can then be sent without that lock.
func (b *Bus) Subscribe(topic string, since *int64, register func(*PendingInput)) (seq int64, snapshot bool, data Index, turn int, err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var input *PendingInput
	if topic != "index" {
		id, ok := strings.CutPrefix(topic, "thread/")
		t, found := b.state.Threads[ID(id)]
		if !ok || !found {
			return 0, false, Index{}, 0, errors.New("unknown topic")
		}
		turn = t.Turn
		work := pendingWork(b.state.Pending, map[ID]bool{t.ID: true})
		input = pendingInput(work[t.ID].visibleInput(t))
	}
	first, last, err := b.db.Bounds(topic)
	if err != nil {
		return 0, false, Index{}, 0, err
	}
	snapshot = since == nil || *since < first-1 || *since > last
	if snapshot && topic == "index" {
		data = index(b.state)
	}
	register(input)
	return last, snapshot, data, turn, nil
}

type Read struct {
	Thread       ID     `json:"thread" jsonschema:"Thread id (thr_...)."`
	Before       string `json:"before,omitempty" jsonschema:"Cursor from the previous page."`
	Limit        int    `json:"limit,omitempty" jsonschema:"Number of turns to read. Defaults to 3."`
	IncludeTools *bool  `json:"include_tools,omitempty" jsonschema:"Include one-line tool summaries. Defaults to true."`
}

// Search ranks every conversation on this machine. A branch answers only for
// its own messages, so inherited ones are found once, at their source.
func (b *Bus) Search(ctx context.Context, query string, limit int) (ledger.Conversations, error) {
	b.mu.Lock()
	threads := make([]ledger.Candidate, 0, len(b.state.Threads))
	for id, t := range b.state.Threads {
		threads = append(threads, ledger.Candidate{ID: id, Name: t.Name, Cwd: t.Cwd, Activity: t.Activity, Archived: t.Archived})
	}
	b.mu.Unlock()
	return b.db.Search(ctx, query, threads, limit)
}

// SearchThread uses exactly the immutable prefixes visible to Read. Hits
// retain their source coordinates.
func (b *Bus) SearchThread(ctx context.Context, query string, thread ID, cursor int64, limit int) (ledger.SearchPage, error) {
	_, _, scope, err := b.history(Read{Thread: thread})
	if err != nil {
		return ledger.SearchPage{}, err
	}
	return b.db.SearchThread(ctx, query, scope, cursor, limit)
}

// UserMessage skips directly over unloaded stretches of tool activity.
func (b *Bus) UserMessage(ctx context.Context, thread ID, seq int64, mode string) (int64, error) {
	if seq < 1 || (mode != "previous" && mode != "next") {
		return 0, errors.New("specify a positive seq and previous or next")
	}
	_, _, scope, err := b.history(Read{Thread: thread})
	if err != nil {
		return 0, err
	}
	return b.db.UserMessage(ctx, scope, seq, mode == "next")
}

func (b *Bus) history(q Read) (Thread, string, []ledger.Segment, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t, ok := b.state.Threads[q.Thread]
	if !ok {
		return Thread{}, "", nil, errors.New("unknown thread")
	}
	_, last, err := b.db.Bounds("thread/" + string(t.ID))
	if err != nil {
		return Thread{}, "", nil, err
	}
	sources := []ledger.Segment{{Thread: t.ID, Through: last}}
	seen := map[ID]bool{t.ID: true}
	for f := t.Fork; f != nil; {
		src, ok := b.state.Threads[f.Source]
		if !ok || seen[f.Source] || f.Through < 0 {
			return Thread{}, "", nil, errors.New("invalid fork history")
		}
		seen[f.Source] = true
		sources = append(sources, ledger.Segment{Thread: src.ID, Through: f.Through})
		f = src.Fork
	}
	// Count from the beginning of the immutable prefix, just as the UI
	// does. This makes cursors short and stable as more turns arrive.
	var length int64
	for i := len(sources) - 1; i >= 0; i-- {
		sources[i].Offset = length
		length += sources[i].Through
	}
	if q.Before != "" {
		thread, value, _ := strings.Cut(q.Before, "/")
		before, err := strconv.ParseInt(value, 10, 64)
		if err != nil || ID(thread) != t.ID || before <= 0 || before > length {
			return Thread{}, "", nil, errors.New("invalid before cursor for this thread")
		}
		for len(sources) > 1 && before <= sources[0].Offset {
			sources = sources[1:]
		}
		sources[0].Through = before - 1 - sources[0].Offset
	}
	return t, describe(b.state, t).Status, sources, nil
}

type readTurn struct {
	source ID
	first  int64
	events []core.Event // collected in reverse ledger order
}

// Read walks backward by turn, releasing SQLite between bounded chunks.
// There is no per-reader state. New events cannot shift an older page.
func (b *Bus) Read(q Read) (string, error) {
	if q.Limit < 0 {
		return "", errors.New("limit must be positive")
	}
	if q.Limit == 0 {
		q.Limit = 3
	}
	t, status, sources, err := b.history(q)
	if err != nil {
		return "", err
	}
	var turns []readTurn
	var more bool
	for _, src := range sources {
		more, err = b.readTurns(src, q.Limit, &turns)
		if err != nil {
			return "", err
		}
		if more {
			break
		}
	}
	var out strings.Builder
	fmt.Fprintf(&out, "%s · %s\n", label(t), status)
	if t.NativeAgent {
		fmt.Fprintf(&out, "Native agent of %s (read-only).\n", t.Parent)
	}
	if t.Fork != nil {
		fmt.Fprintf(&out, "Forked from %s. Inherited turns belong to this conversation up to the fork point.\n", t.Fork.Source)
	}
	if more {
		fmt.Fprintf(&out, "Showing %d recent turns. Earlier history available.\n", len(turns))
	} else if len(turns) > 0 {
		out.WriteString("Start of history.\n")
	}
	// An asynchronous decision and its later delivery may straddle a
	// page boundary. Show the answer once per page, even on a one-turn read.
	answers := make(map[string]bool)
	for _, turn := range slices.Backward(turns) {
		if turn.source != t.ID {
			fmt.Fprintf(&out, "\n--- Turn inherited from %s ---\n", turn.source)
		} else {
			fmt.Fprintf(&out, "\n--- Turn in %s ---\n", t.ID)
		}
		turn.write(&out, q.IncludeTools == nil || *q.IncludeTools, answers)
	}
	if t.NativePath != "" {
		fmt.Fprintf(&out, "\nNative session: %s\n", t.NativePath)
	}
	if more {
		next := fmt.Sprintf("%s/%d", t.ID, turns[len(turns)-1].first)
		fmt.Fprintf(&out, "\nFor earlier context, continue with thread_read(thread=%q, before=%q).\n", t.ID, next)
	}
	return out.String(), nil
}

// Stop after finding the first event beyond the page. The preceding turn
// can itself contain thousands of events.
func (b *Bus) readTurns(src ledger.Segment, limit int, turns *[]readTurn) (bool, error) {
	var turn readTurn
	var started, hasInput bool
	var startID string
	finish := func() {
		if len(turn.events) != 0 {
			turn.source = src.Thread
			*turns = append(*turns, turn)
			turn = readTurn{}
		}
		started, hasInput, startID = false, false, ""
	}
	before := src.Through + 1
	for before > 1 {
		rows, err := b.db.Before("thread/"+string(src.Thread), before, 128)
		if err != nil {
			return false, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			before = row.Seq
			var e core.Event
			if err := json.Unmarshal(row.Data, &e); err != nil {
				return false, err
			}
			switch e.Kind {
			case core.EvTurnStarted, core.EvInput, core.EvSent, core.EvMessage, core.EvTurnCompleted,
				core.EvToolStarted, core.EvRequest, core.EvRequestResolved, core.EvNotice:
			default:
				continue
			}
			// Some clients acknowledge input before reporting turn start.
			// A read may fall between those two events.
			// Keep startup notices with the turn they precede. In a
			// nested fork each source can have its own client startup.
			beforeStart := e.Kind == core.EvNotice || (e.Kind == core.EvInput && startID != "" && e.TurnID == startID)
			if started && !beforeStart || hasInput && e.Kind == core.EvTurnCompleted {
				finish()
			}
			if len(*turns) == limit {
				return true, nil
			}
			if e.Kind == core.EvTurnStarted {
				started, startID = true, e.TurnID
			}
			if e.Kind == core.EvInput {
				hasInput = true
			}
			turn.first = src.Offset + row.Seq
			turn.events = append(turn.events, e)
		}
	}
	finish()
	return false, nil
}

func (turn readTurn) write(out *strings.Builder, tools bool, answers map[string]bool) {
	var last string
	for _, e := range slices.Backward(turn.events) {
		switch e.Kind {
		case core.EvInput:
			if e.Origin == core.OriginUser {
				if !answers[e.AnswerTo] {
					fmt.Fprintf(out, "User: %s\n", e.Text)
				}
				for _, p := range e.Parts {
					if p.Kind == core.PartImage && p.Path != "" {
						fmt.Fprintf(out, "Image: %s\n", p.Path)
					}
				}
			} else if len(e.Delivered) > 0 {
				for _, m := range e.Delivered {
					if m.ID == "" {
						fmt.Fprintf(out, "From %s: %s\n", m.From, m.Text)
					} else if m.Kind != "answer" || !answers[m.Request] {
						fmt.Fprintf(out, "From %s [%s]: %s\n", m.From, m.ID, m.Text)
					}
				}
			} else if e.Text != "" {
				fmt.Fprintf(out, "%s: %s\n", e.Origin, e.Text)
			}
		case core.EvSent:
			fmt.Fprintf(out, "To %s [%s]: %s\n", e.To, e.ItemID, e.Text)
		case core.EvMessage:
			fmt.Fprintf(out, "Assistant: %s\n", e.Text)
			last = e.Text
		case core.EvTurnCompleted:
			if e.Text != "" && e.Text != last {
				fmt.Fprintf(out, "Assistant: %s\n", e.Text)
			}
			if e.Outcome != "" && e.Outcome != core.OutcomeDone {
				fmt.Fprintf(out, "Turn %s %s\n", e.Outcome, e.Error)
			}
		case core.EvToolStarted:
			if tools && e.Tool != nil {
				fmt.Fprintf(out, "Tool: %s\n", shorten(strings.Join(strings.Fields(e.Tool.Title), " "), 240))
			}
		case core.EvRequest:
			if q := e.Request; q != nil {
				if q.Kind == core.RequestQuestion {
					fmt.Fprintf(out, "Question: %s\n", questionText(*q))
				} else {
					fmt.Fprintf(out, "Approval requested: %s\n", q.Title)
				}
			}
		case core.EvRequestResolved:
			if r := e.Resolution; r != nil && e.Request != nil {
				if e.Request.Kind == core.RequestQuestion {
					if e.Request.Async {
						answers[string(turn.source)+"/"+e.Request.ID] = true
					}
					who := "User"
					if r.By != "" {
						who = string(r.By)
					}
					for _, field := range e.Request.Questions {
						fmt.Fprintf(out, "%s answered %q: %s\n", who, field.Text, r.Answers[field.ID])
					}
				} else if r.Allow {
					fmt.Fprintf(out, "User approved %s\n", e.Request.Title)
				} else {
					fmt.Fprintf(out, "User denied %s %s\n", e.Request.Title, r.Message)
				}
			}
		case core.EvNotice:
			fmt.Fprintf(out, "Lumi: %s\n", strings.TrimSpace(e.Text+" "+e.Error))
		}
	}
}
