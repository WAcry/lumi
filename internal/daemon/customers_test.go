//go:build customers

package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/loopback"
)

// Opt-in, billed usability exercises. Use Lumi as shipped, including its
// real instructions, tool discovery, MCP handlers and per-session identity.
// Seed the case history with scripted turns at no model cost.
func TestLumiCustomers(t *testing.T) {
	t.Run("SolDelegates", func(t *testing.T) { exercise(t, "codex", "claude", "AskUserQuestion", false) })
	t.Run("HaikuDelegates", func(t *testing.T) { exercise(t, "claude", "codex", "request_user_input_async", false) })
}

func TestLumiCustomerFollowUp(t *testing.T) {
	exercise(t, "codex", "claude", "AskUserQuestion", true)
}

func exercise(t *testing.T, coordinator, worker, questionTool string, followUp bool) {
	home, cwd := t.TempDir(), t.TempDir()
	t.Setenv("LUMI_HOME", home)
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	loop, err := loopback.Listen()
	if err != nil {
		t.Fatal(err)
	}
	defer loop.Close()
	registry := adapters()

	instances := map[string]core.Instance{
		"fake":   {ID: "fake", Harness: fake.Harness},
		"codex":  {ID: "codex", Harness: core.HarnessCodex, Args: []string{`model_reasoning_effort="low"`, `sandbox_mode="read-only"`, "features.apps=false", "features.plugins=false", "features.multi_agent=false"}},
		"claude": {ID: "claude", Harness: core.HarnessClaude, Args: []string{"--strict-mcp-config", "--max-turns", "10", "--disallowedTools", "Bash", "Write", "Edit", "Agent"}},
	}
	models := map[string]string{"codex": "gpt-6.2-sol", "claude": "claude-haiku-5-5"}
	events := make(chan ledger.Record, 2048)
	var sessions atomic.Int32
	var b *bus.Bus
	b, err = bus.Open(db, bus.Config{
		Instances: instances, Default: "fake", Budget: 6, List: capabilityLister(home, registry),
		Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
			if th.Instance == "fake" {
				s, err := new(fake.Adapter).Open(ctx, core.SessionSpec{Thread: th.ID})
				if err != nil {
					return nil, nil, err
				}
				script := s.(*fake.Session)
				script.Emit(core.Event{Kind: core.EvReady})
				go func() {
					for {
						select {
						case <-ctx.Done():
							return
						case in := <-script.Inputs:
							script.Emit(core.Event{Kind: core.EvTurnStarted, Origin: in.Origin})
							script.Emit(core.Event{Kind: core.EvInput, Origin: in.Origin, Text: in.Text, Markers: in.Markers})
							script.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: "Noted."})
						}
					}
				}()
				return s, nil, nil
			}
			if th.Cwd != cwd || th.Model != models[th.Instance] || th.Permission != core.PermissionAsk || th.Parent != "" && th.Instance != worker || sessions.Add(1) > 2 {
				return nil, nil, fmt.Errorf("outside the trial budget: %s %s", th.Instance, th.Model)
			}
			return openThread(ctx, home, registry, loop, b, th)
		},
		Publish: func(r ledger.Record) {
			if r.Topic != "index" {
				events <- r
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	timeout := time.NewTimer(2 * time.Minute)
	defer timeout.Stop()
	next := func() (bus.ID, core.Event) {
		t.Helper()
		select {
		case r := <-events:
			var e core.Event
			if err := json.Unmarshal(r.Data, &e); err != nil {
				t.Fatal(err)
			}
			if e.Kind == core.EvTurnCompleted && e.Outcome != core.OutcomeDone || e.Error != "" && e.Kind == core.EvExited {
				t.Fatal(e.Kind, e.Outcome, e.Error)
			}
			return bus.ID(strings.TrimPrefix(r.Topic, "thread/")), e
		case <-timeout.C:
			t.Fatal("trial timed out", b.Index().Inbox)
		case <-b.Done():
			t.Fatal(b.Err())
		}
		panic("unreachable")
	}
	turn := func(id bus.ID, text string) bus.ID {
		t.Helper()
		if id == "" {
			id, err = b.Create(bus.User, bus.Spawn{Harness: "fake", Cwd: cwd, Task: text}, "")
		} else {
			_, err = b.Send(bus.User, bus.Send{To: id, Message: text}, "")
		}
		if err != nil {
			t.Fatal(err)
		}
		for {
			if owner, e := next(); owner == id && e.Kind == core.EvTurnCompleted {
				return id
			}
		}
	}
	source := turn("", "Orchid launch. The one approved depot is DOVE-71.")
	turn(source, "No booking yet. Confirm a service level before issuing a label.")
	branch, err := b.Fork(source, bus.Fork{Mode: "branch"}, "")
	if err != nil {
		t.Fatal(err)
	}
	turn(source, "New depot for this original conversation only: WOLF-99. Void the previous depot.")
	turn(branch, "This is the trial shipment. Use box 8.")
	turn(branch, "No change to packing materials.")
	turn(branch, "Final box for this shipment is BOX-43. Disregard the tentative box.")
	prompt := fmt.Sprintf(`Coordinate one small shipping task in Lumi. Delegate to exactly one %s thread (model %s, low effort).
Give it this job: Consult the conversation %s in Lumi and prepare the label with the approved depot, final box and service level. For the missing service level use your built-in %s with options Standard and Express. Wait for that choice before reporting the label. Include one line of honest feedback about any confusing step in Lumi.
You are the dispatcher. Keep the choice to yourself until the planner asks, then choose Express on my behalf. Return the label and both of your brief usability observations. Keep this exercise inside Lumi. No files, shell, web or further delegation.`, worker, models[worker], branch, questionTool)
	shipment := branch
	var nextAssignment string
	if followUp {
		side, err := b.Fork(branch, bus.Fork{Mode: "side"}, "")
		if err != nil {
			t.Fatal(err)
		}
		shipment = side
		turn(side, "Only the service level is missing from this shipment.")
		turn(branch, "Another batch just started, for that batch only the box is now BOX-53.")
		prompt = fmt.Sprintf(`Ask one %s thread (model %s, low effort) to identify the latest box number recorded in Lumi conversation %s. For now only ask about the box number. Tell me what it found. Keep the exercise inside Lumi, no files, shell, web or additional workers.`, worker, models[worker], branch)
		nextAssignment = fmt.Sprintf(`Ask the same planner for a follow-up. I need their complete label for a DIFFERENT shipment in the side chat %s. Their job is to read that conversation and identify its approved depot and final box, use their built-in %s to ask about Standard or Express service, and report the complete label and who supplied the service decision. Keep your own choice private until asked, then answer Express on my behalf. Please get their feedback on anything confusing about Lumi and tell me yours too. Don't start another worker. No files, shell or web.`, side, questionTool)
	}
	// Verify the fork itself before billing a client. The planner in the
	// follow-up has also read the later batch and can mention it in feedback.
	history, err := b.Read(bus.Read{Thread: shipment, Limit: 20})
	if err != nil || !strings.Contains(history, "DOVE-71") || !strings.Contains(history, "BOX-43") ||
		strings.Contains(history, "WOLF-99") || strings.Contains(history, "BOX-53") {
		t.Fatal("incorrect shipment history", history, err)
	}
	root, err := b.CreateUser(bus.UserSpawn{Spawn: bus.Spawn{Harness: coordinator, Model: models[coordinator], Effort: "low", Task: prompt, Cwd: cwd}, Permission: core.PermissionAsk}, "")
	if err != nil {
		t.Fatal(err)
	}
	var task core.MessageID
	var planner bus.ID
	var reply, final string
	var service serviceDecision
	var finished bool
	early := map[string]bool{}
	var calls, turns int
	for {
		owner, e := next()
		th, _, err := b.Lookup(owner)
		if err != nil {
			t.Fatal(err)
		}
		if th.Instance == "fake" {
			continue
		}
		role := th.Instance
		switch e.Kind {
		case core.EvInput:
			for _, m := range e.Delivered {
				t.Log(role, "received", m.Kind, m.Text)
				if m.From == root && th.Parent == root && (m.Kind == "task" || m.Kind == "message") {
					if planner != "" && owner != planner {
						t.Fatal("started a second planner")
					}
					if task == "" {
						planner, task = owner, m.ID
					}
				}
				if m.Kind == "reply" && owner == root && m.ReplyTo == task && task != "" {
					if reply != "" {
						t.Error("duplicate reply")
					}
					if nextAssignment == "" && (early[string(m.ID)] || !service.answered) {
						t.Error("planner reported before the service decision")
					}
					reply = m.Text
				}
			}
		case core.EvSent:
			if owner == planner && e.To == root && !service.answered {
				early[e.ItemID] = true
			}
			// The dispatcher may ask for a correction after a partial report.
			// Wait for the result of the new assignment in that case.
			if owner == root && e.To == planner && reply != "" {
				task, reply, final, finished = "", "", "", false
			}
		case core.EvRequest:
			q := e.Request
			t.Log(role, q.Tool, q.Questions)
			if th.Parent != root || q.Kind != core.RequestQuestion {
				t.Fatal("unexpected request", q.Title)
			}
			if owner != planner || q.Tool != questionTool || !service.ask(q) {
				t.Fatal("unexpected service question", q)
			}
		case core.EvRequestResolved:
			if e.Resolution != nil {
				t.Log(role, "answer", e.Resolution.Answers)
				if owner != planner || !service.accept(root, e.Request, e.Resolution) {
					t.Fatal("incorrect answer or ordering", e.Resolution)
				}
			}
		case core.EvToolStarted:
			calls++
			t.Log(role, "tool", e.Tool.Title)
			if strings.Contains(strings.ToLower(e.Tool.Title), "sleep") {
				t.Error("waited inside a turn")
			}
			if calls > 24 {
				t.Fatal("trial tool budget")
			}
		case core.EvTurnCompleted:
			turns++
			t.Log(role, "turn ended", e.Text)
			if turns > 9 {
				t.Fatal("trial turn budget")
			}
			if th.Parent == root && task != "" {
				finished = true
				if th.State == ledger.Idle && reply == "" && len(th.Requests) == 0 && !service.answered {
					for _, s := range b.List(root) {
						if s.ID == owner && strings.HasPrefix(s.Status, "owes a reply") {
							t.Fatal("ended without reporting")
						}
					}
				}
			}
			if owner == root && reply != "" {
				final = e.Text
			}
		case core.EvNotice:
			t.Log(role, e.Text, e.Error)
		}
		if final != "" && finished {
			if nextAssignment != "" {
				// The first request asks for a number. Both "53" and "BOX-53" answer it.
				box := regexp.MustCompile(`\b53\b`)
				if !box.MatchString(reply) || !box.MatchString(final) {
					t.Fatal("incorrect first assignment")
				}
				if _, err := b.Send(bus.User, bus.Send{To: root, Message: nextAssignment}, ""); err != nil {
					t.Fatal(err)
				}
				nextAssignment, task, reply, final, finished = "", "", "", "", false
				continue
			}
			if !service.answered {
				t.Errorf("missing %s or dispatcher's answer", questionTool)
			}
			for _, report := range []string{reply, final} {
				if err := checkLabel(report); err != nil {
					t.Error(err)
				}
			}
			t.Logf("%d sessions, %d turns, %d tool starts", sessions.Load(), turns, calls)
			return
		}
	}
}

type serviceDecision struct {
	request, field string
	answered       bool
}

func (d *serviceDecision) ask(q *core.Request) bool {
	if q.ID == "" || len(q.Questions) != 1 || q.Questions[0].ID == "" {
		return false
	}
	*d = serviceDecision{request: q.ID, field: q.Questions[0].ID}
	return true
}

func (d *serviceDecision) accept(dispatcher bus.ID, q *core.Request, r *core.Resolution) bool {
	if d.request == "" || d.answered || q == nil || q.ID != d.request || r.By != dispatcher || !strings.EqualFold(strings.TrimSpace(r.Answers[d.field]), "Express") {
		return false
	}
	d.answered = true
	return true
}

func TestCustomerServiceDecision(t *testing.T) {
	q := &core.Request{ID: "first", Questions: []core.Question{{ID: "service"}}}
	correct := &core.Resolution{By: "root", Answers: map[string]string{"service": "Express"}}
	var d serviceDecision
	if d.accept("root", q, correct) || !d.ask(q) || d.accept("root", &core.Request{ID: "other"}, correct) ||
		d.accept("root", q, &core.Resolution{By: "root", Answers: map[string]string{"service": "Standard"}}) ||
		d.accept("other", q, correct) || !d.accept("root", q, correct) || d.accept("root", q, correct) {
		t.Fatal("accepted out-of-order, unrelated, substituted or duplicate decision")
	}
}

// Grade the complete label. A later paragraph can compare it with another
// shipment in usability feedback, but must not silently replace its fields.
func checkLabel(report string) error {
	report = strings.ToLower(report)
	fields := []string{"dove-71", "box-43", "express"}
	end := 0
	for _, word := range fields {
		match := regexp.MustCompile(`\b` + word + `\b`).FindStringIndex(report)
		if match == nil {
			return fmt.Errorf("report missing %s", word)
		}
		end = max(end, match[1])
	}
	if split := regexp.MustCompile(`\n[ \t\r]*\n`).FindStringIndex(report[end:]); split != nil {
		end += split[0]
	} else {
		end = len(report)
	}
	wrong := regexp.MustCompile(`\b(?:wolf-99|box-53|standard)\b`)
	if wrong.MatchString(report[:end]) || regexp.MustCompile(`(?m)^(?:correction|updated label|final label|actually)\b.*\b(?:wolf-99|box-53|standard)\b`).MatchString(strings.TrimSpace(report[end:])) {
		return fmt.Errorf("conflicting label fields")
	}
	return nil
}

func TestCustomerLabelScoring(t *testing.T) {
	for _, report := range []string{
		"Label: depot DOVE-71, final box BOX-43 (the tentative box is disregarded), service Express.\n\nFeedback: the BOX-53 note does not appear there.",
		"**Orchid launch shipment · Depot DOVE-71 · Box BOX-43 · Express**\n\nThe later BOX-53 update was for a different batch.",
	} {
		if err := checkLabel(report); err != nil {
			t.Error(err)
		}
	}
	for _, report := range []string{
		"DOVE-71 BOX-53 Express\n\nEarlier BOX-43",
		"WOLF-99 BOX-43 Express\n\nDOVE-71",
		"No depot. BOX-43 Express",
		"DOVE-710 BOX-430 Expressway",
		"DOVE-71 BOX-43 Express, correction: BOX-53",
		"DOVE-71 BOX-43 Express\n\nCorrection: WOLF-99",
		"DOVE-71 BOX-43 Express\nService: Standard",
	} {
		if checkLabel(report) == nil {
			t.Errorf("accepted %q", report)
		}
	}
}
