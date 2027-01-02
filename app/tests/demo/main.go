// Seed a fresh private ledger with a believable working day. Use it to judge
// layout, search and previews by eye. Real conversations vary in length,
// language and shape in ways the numbered test fixtures do not.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type thread struct {
	Key, Name, Cwd, Instance, Model, Effort, Ago string
	Parent, Fork, Mode, Side                     string
	Native, Pinned, Archived                     bool
	State, Problem                               string
	Tokens                                       int64
	// Each step is a role and its text. u and a are the user and the agent,
	// r is a thought, sh is a command, w a changed file, and from:KEY a
	// message another conversation sent here.
	Talk [][]string
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	home := os.Getenv("LUMI_HOME")
	path := filepath.Join(home, "lumi.db")
	if _, err := os.Stat(path); !os.IsNotExist(err) || os.Getenv("LUMI_FAKE") != "1" || home == "" {
		panic("demo needs a fresh fake home")
	}
	data, err := os.ReadFile(os.Args[1])
	must(err)
	var day []thread
	must(json.Unmarshal(data, &day))
	db, err := ledger.Open(path)
	must(err)
	defer db.Close()

	ids := map[string]core.ThreadID{}
	for _, t := range day {
		ids[t.Key] = core.NewThreadID()
	}
	now := time.Now()
	roots := map[string]core.ThreadID{}
	depths := map[string]int{}
	lengths := map[string]int64{}
	var threads []ledger.Thread
	var events []ledger.Record
	for _, d := range day {
		ago, err := time.ParseDuration(d.Ago)
		must(err)
		id := ids[d.Key]
		at := now.Add(-ago)
		settings := core.Settings{Model: d.Model, Effort: d.Effort}
		t := ledger.Thread{ID: id, Root: id, Machine: db.Machine, Name: d.Name, Instance: d.Instance, Harness: "fake",
			State: ledger.Idle, Cwd: d.Cwd, Activity: at, Created: at.Add(-time.Hour), Pinned: d.Pinned, Archived: d.Archived,
			NativeAgent: d.Native, Settings: settings, Effective: settings}
		if d.State != "" {
			t.State, t.Problem = d.State, d.Problem
		}
		if d.Archived {
			t.ArchiveChangedAt = at
		}
		if d.Native {
			t.NativeID = d.Key
		}
		if d.Parent != "" {
			t.Parent, t.Root, t.Depth = ids[d.Parent], roots[d.Parent], depths[d.Parent]+1
		}
		if d.Side != "" {
			t.SideOf = ids[d.Side]
			t.Fork = &ledger.Fork{Mode: "side", Source: ids[d.Side], Through: lengths[d.Side]}
		}
		if d.Fork != "" {
			mode := d.Mode
			if mode == "" {
				mode = "branch"
			}
			t.Fork = &ledger.Fork{Mode: mode, Source: ids[d.Fork], Through: lengths[d.Fork]}
		}
		roots[d.Key], depths[d.Key] = t.Root, t.Depth

		var seq int64
		clock := at.Add(-time.Duration(len(d.Talk)) * 40 * time.Second)
		add := func(e core.Event) {
			clock = clock.Add(11 * time.Second)
			e.At = clock
			events = append(events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)})
			seq++
		}
		open := false
		finish := func() {
			if open {
				add(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, ForkPoint: fmt.Sprint(d.Key, seq)})
			}
			open = false
		}
		begin := func() {
			finish()
			open = true
			t.Turn++
			add(core.Event{Kind: core.EvTurnStarted})
		}
		for _, step := range d.Talk {
			role, text := step[0], step[1]
			item := fmt.Sprint(d.Key, "-", seq)
			switch {
			case role == "u":
				begin()
				add(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: text})
			case strings.HasPrefix(role, "from:"):
				begin()
				from := ids[role[5:]]
				kind := "message"
				if from == t.Parent {
					kind = "task"
				}
				add(core.Event{Kind: core.EvInput, Origin: core.OriginAgent,
					Delivered: []core.Delivered{{ID: core.NewMessageID(), From: from, Kind: kind, Text: text}}})
			case role == "a":
				add(core.Event{Kind: core.EvMessage, ItemID: item, Text: text})
				t.ReplyAt = clock
			case role == "r":
				add(core.Event{Kind: core.EvReasoning, ItemID: item, Text: text})
			case role == "sh":
				out := ""
				if len(step) > 2 {
					out = step[2]
				}
				add(core.Event{Kind: core.EvToolCompleted, ItemID: item, Tool: &core.ToolCall{
					Name: "commandExecution", Title: "Shell: " + text, Command: text, Output: out, Status: "ok"}})
			case role == "w":
				add(core.Event{Kind: core.EvToolCompleted, ItemID: item, Tool: &core.ToolCall{
					Name: "fileChange", Title: "Edit: " + text, Status: "ok",
					Changes: []core.FileChange{core.NewChange(text, "update", "", step[2])}}})
			default:
				panic("unknown step " + role)
			}
		}
		if d.Tokens > 0 {
			add(core.Event{Kind: core.EvUsage, Usage: &core.Usage{ContextTokens: d.Tokens, ContextWindow: 400000,
				Last: &core.Tokens{Input: d.Tokens - 900, Cached: d.Tokens * 4 / 5, Output: 900}}})
		}
		finish()
		lengths[d.Key] = seq
		threads = append(threads, t)
	}
	must(db.Commit(ledger.State{}, ledger.State{}, threads, events, "", nil))
	must(json.NewEncoder(os.Stdout).Encode(ids))
}
