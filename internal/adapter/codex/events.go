package codex

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type wireError struct{ Message string }

type turn struct {
	ID, Status, RootTurnID string
	Items                  []item
	Error                  wireError
}

// A subset of the v2 ThreadItem union. Content, Output and Result have
// different shapes depending on the item type.
type item struct {
	Type, ID, Status, Text string
	Phase, Delivery        string
	Summary                []string
	Questions              []struct {
		Title    string
		IsSecret bool
		Options  []string
	}
	ClientID, Namespace, Kind      string
	AgentThreadID, AgentPath       string
	Prompt, Model, ReasoningEffort string
	ReceiverThreadIDs              []string
	Content, Output, Result        json.RawMessage
	Command, AggregatedOutput      string
	ExitCode                       *int
	Changes                        []struct {
		Path, Diff string
		Kind       struct {
			Type     string
			MovePath string `json:"move_path"`
		}
	}
	Server, Tool, Query, Path string
	Error                     wireError
}

func (it item) finalAnswer() bool {
	return it.Type == "agentMessage" && it.Delivery != "async" && (it.Phase == "" || it.Phase == "final_answer") && strings.TrimSpace(it.Text) != ""
}

func (it item) delegation() (string, bool) {
	if it.Type != "functionCallOutput" || it.Namespace != "lumi" || it.Kind != "delegation" {
		return "", false
	}
	var output string
	err := json.Unmarshal(it.Output, &output)
	return output, err == nil
}

func (it item) contains(marker core.MessageID) bool {
	// Assistant replies and tool logs can quote markers that weren't input.
	if it.Type == "userMessage" {
		if slices.Contains(strings.Split(it.ClientID, ","), string(marker)) {
			return true
		}
		var parts []struct{ Type, Text string }
		if json.Unmarshal(it.Content, &parts) == nil {
			for _, part := range parts {
				if part.Type == "text" && strings.Contains(part.Text, string(marker)) {
					return true
				}
			}
		}
	}
	text, ok := it.delegation()
	return ok && strings.Contains(text, string(marker))
}

type summaryStream struct {
	strings.Builder
	index int
}

type notification struct {
	ThreadID, TurnID, ItemID string
	Turn                     turn
	Item                     item
	Delta, Message           string
	SummaryIndex             int
	Error                    wireError
	Status                   struct{ Type string }
	RequestID                json.RawMessage
	ThreadSettings           nativeSettings
	TokenUsage               struct {
		Last struct {
			TotalTokens, InputTokens, CachedInputTokens, OutputTokens int64
			CacheWriteInputTokens, ReasoningOutputTokens              *int64
		}
		ModelContextWindow int64
	}
	RateLimits struct{ Primary, Secondary *window }
}

func (i *instance) dispatch(msg packet) {
	if msg.Method == "" {
		return
	}
	if msg.ID != nil {
		i.handleRequest(msg)
		return
	}
	if msg.Method == "mcpServer/startupStatus/updated" {
		var m struct{ ThreadID, Name, Status string }
		if json.Unmarshal(msg.Params, &m) == nil && m.Name != "" {
			if s := i.sessions[m.ThreadID]; s != nil {
				s.servers[m.Name] = m.Status
			}
		}
		return
	}
	var n notification
	switch msg.Method {
	case "turn/started", "turn/completed", "item/started", "item/completed",
		"item/commandExecution/outputDelta", "item/commandExecution/terminalInteraction",
		"item/agentMessage/delta", "item/reasoning/summaryTextDelta", "thread/tokenUsage/updated", "account/rateLimits/updated",
		"thread/status/changed", "thread/settings/updated", "thread/closed", "serverRequest/resolved", "error", "warning":
		if err := json.Unmarshal(msg.Params, &n); err != nil {
			if s := i.sessions[n.ThreadID]; s != nil {
				s.emit(core.Event{Kind: core.EvNotice, Text: msg.Method + ": " + err.Error()})
			}
			return
		}
	default:
		return
	}
	if msg.Method == "account/rateLimits/updated" {
		for _, s := range i.sessions {
			s.usage.Limits = limits(n.RateLimits.Primary, n.RateLimits.Secondary)
			s.usageEvent("", true)
		}
	} else if s := i.owner(n.ThreadID, n.Turn.RootTurnID); s != nil {
		if msg.Method == "item/started" || msg.Method == "item/completed" {
			s.observeChild(n.ThreadID, n.Item, msg.Method == "item/completed")
		}
		if s.NativeID() == n.ThreadID {
			s.notify(msg.Method, n)
		} else {
			s.childEvent(msg.Method, n)
		}
	}
}

// Preserve wire order for this session. The instance loop still owns
// sibling traffic and the parent's thread/closed (which would call exit).
func (s *session) drain(p *process) {
	p.queue = slices.DeleteFunc(p.queue, func(msg packet) bool {
		var n struct {
			ThreadID string
			Turn     struct{ RootTurnID string }
		}
		if json.Unmarshal(msg.Params, &n) != nil || n.ThreadID == "" ||
			msg.Method == "thread/closed" && n.ThreadID == s.NativeID() ||
			s.instance.owner(n.ThreadID, n.Turn.RootTurnID) != s {
			return false
		}
		s.instance.dispatch(msg)
		return true
	})
}

// App-server attaches us to every native thread. Follow-up and nested turns
// carry the root turn ID, while approval requests carry only the child ID.
func (i *instance) owner(thread, rootTurn string) *session {
	if s := i.sessions[thread]; s != nil {
		return s
	}
	for _, s := range i.sessions {
		if _, ok := s.children[thread]; ok || rootTurn != "" && s.latestTurn == rootTurn {
			return s
		}
	}
	return nil
}

func (s *session) childEvent(method string, n notification) {
	id := n.ThreadID
	child := s.children[id]
	agent := child.agent
	agent.ID = id
	switch method {
	case "turn/started":
		child.id, child.active, child.agent = n.Turn.ID, true, agent
		s.emit(core.Event{Agent: &agent, Kind: core.EvTurnStarted, TurnID: child.id})
		for _, m := range child.pending {
			child.input(s, m)
		}
		child.pending = nil
		s.children[id] = child
		s.childChanged()
	case "item/started", "item/completed":
		it, done := n.Item, method == "item/completed"
		e := core.Event{Agent: &agent, TurnID: n.TurnID, ItemID: it.ID}
		if done && it.Type == "userMessage" {
			text := it.inputText()
			if text == "" {
				return
			}
			sender, emit := child.receive(text)
			s.children[id] = child
			if !emit {
				return
			}
			e.Kind, e.Text, e.AgentFrom = core.EvInput, text, sender
		} else if done && it.Type == "reasoning" && len(it.Summary) > 0 {
			e.Kind, e.Text = core.EvReasoning, strings.TrimSpace(strings.Join(it.Summary, "\n\n"))
			if e.Text == "" {
				return
			}
		} else if done && it.Type == "agentMessage" {
			e.Kind, e.Text = core.EvMessage, it.Text
			if q := it.asyncQuestion(); q != nil {
				// A native agent has no independent input channel. Surface
				// the request in the owner, who can relay the answer.
				q.Agent = agent.Name
				if q.Agent == "" {
					q.Agent = id
				}
				q.Title = q.Agent + " · " + q.Title
				s.emit(core.Event{Kind: core.EvRequest, Request: q, ItemID: it.ID})
				if e.Text == "" {
					var lines []string
					for _, field := range q.Questions {
						lines = append(lines, field.Text)
					}
					e.Text = strings.Join(lines, "\n")
				}
			}
		} else if e.Tool = it.toolCall(done); e.Tool != nil {
			e.Kind = core.EvToolStarted
			if done {
				e.Kind = core.EvToolCompleted
			}
		} else {
			return
		}
		s.emit(e)
	case "serverRequest/resolved":
		s.resolved(string(n.RequestID), nil)
	case "turn/completed":
		outcome := core.OutcomeDone
		if n.Turn.Status == "interrupted" {
			outcome = core.OutcomeInterrupted
		} else if n.Turn.Status == "failed" {
			outcome = core.OutcomeFailed
		}
		s.finishChild(id, n.Turn.ID, outcome, n.Turn.Error.Message)
	case "thread/closed", "thread/status/changed":
		if method == "thread/closed" || n.Status.Type == "notLoaded" {
			s.endChild(id, "")
			delete(s.children, id)
			s.childChanged()
		} else if n.Status.Type == "systemError" {
			s.finishChild(id, "", core.OutcomeFailed, "")
		}
	}
}

func (s *session) endChild(thread, turn string) {
	s.finishChild(thread, turn, core.OutcomeInterrupted, "")
}

func (s *session) finishChild(thread, turn string, outcome core.Outcome, problem string) {
	child := s.children[thread]
	if turn == "" {
		s.clearRequests(thread)
	} else {
		s.clearRequests(thread, turn)
		if child.id != "" && child.id != turn {
			return
		}
		child.id = turn
	}
	if child.active && child.agent.ID != "" {
		s.emit(core.Event{Agent: &child.agent, Kind: core.EvTurnCompleted, TurnID: child.id, Outcome: outcome, Error: problem})
	}
	child.active = false
	child.projected = nil
	s.children[thread] = child
	s.childChanged()
}

func (s *session) childChanged() {
	// Child turns have no corresponding tool event to recheck idle unload.
	if s.updateBusy() && s.currentTurn() == "" {
		s.emit(core.Event{Kind: core.EvBackground})
	}
}

func (s *session) updateBusy() bool {
	busy := len(s.commands) != 0
	for _, child := range s.children {
		if child.active {
			busy = true
			break
		}
	}
	return s.background.Swap(busy) != busy
}

func (s *session) currentTurn() string {
	if _, open := s.finals[s.latestTurn]; open {
		return s.latestTurn
	}
	return ""
}

func (s *session) notify(method string, n notification) {
	e := core.Event{TurnID: n.TurnID, ItemID: n.ItemID}
	switch method {
	case "item/commandExecution/outputDelta", "item/commandExecution/terminalInteraction":
		if s.currentTurn() == "" && s.commands[n.ItemID] {
			s.emit(core.Event{Kind: core.EvBackground})
		}
		return
	case "thread/settings/updated":
		s.updateSettings(n.ThreadSettings.settings())
		return
	case "turn/started":
		if s.reviewID != "" {
			// app-server now expects the delegate's ID for turn/interrupt.
			s.reviewID = n.Turn.ID
			return
		}
		id := n.Turn.ID
		s.latestTurn, s.finals[id] = id, ""
		origin := core.OriginSelf
		for _, sub := range s.inputs {
			if sub.turn == id || sub.Compact {
				origin = sub.Origin
				break
			}
		}
		s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: id, Origin: origin})
		for k, sub := range s.inputs {
			if !sub.Compact {
				continue
			}
			s.inputs = slices.Delete(s.inputs, k, k+1)
			for _, id := range sub.Markers {
				if err := os.WriteFile(s.compactReceipt(id), []byte("confirmed"), 0600); err != nil {
					sub.ack <- err
					return
				}
			}
			s.emit(core.Event{Kind: core.EvInput, Origin: sub.Origin, Text: sub.Text, Markers: sub.Markers, TurnID: id})
			sub.ack <- nil
			return
		}
		return
	case "turn/completed":
		id := n.Turn.ID
		if id == "" {
			return
		}
		text, open := s.finals[id]
		delete(s.finals, id)
		// A terminal snapshot can carry a receipt even if item/completed
		// never arrived. A superseded turn must not take its successor down.
		for _, it := range n.Turn.Items {
			if len(s.inputs) == 0 {
				break
			}
			if it.Type == "userMessage" || it.Type == "functionCallOutput" {
				s.confirm(core.Event{TurnID: id, ItemID: it.ID}, it)
			}
		}
		s.inputs = slices.DeleteFunc(s.inputs, func(sub *submission) bool {
			if sub.turn != id {
				return false
			}
			if sub.Steer || id != s.latestTurn {
				sub.ack <- core.ErrUnconfirmed
			} else {
				sub.ack <- errors.New("codex turn ended before input was confirmed")
			}
			return true
		})
		// A terminal event can trail even the next turn's completion.
		if !open || id != s.latestTurn {
			s.clearRequests(s.NativeID(), id)
			return
		}
		e.Kind, e.TurnID, e.Text, e.Error = core.EvTurnCompleted, id, text, n.Turn.Error.Message
		for _, it := range n.Turn.Items {
			if it.finalAnswer() {
				e.Text = it.Text
			}
		}
		switch n.Turn.Status {
		case "completed":
			e.ForkPoint = id
			e.Outcome = core.OutcomeDone
		case "interrupted":
			e.Outcome = core.OutcomeInterrupted
		default:
			e.Outcome = core.OutcomeFailed
		}
		s.clearRequests(s.NativeID(), id, s.reviewID)
		s.reset()
		s.emit(e)
		return
	case "item/reasoning/summaryTextDelta":
		// textDelta and reasoning.content may contain non-display data.
		// Only summary parts belong in the UI or ledger.
		if n.Delta == "" || (s.summaries[n.ItemID] == nil && strings.TrimSpace(n.Delta) == "") {
			return
		}
		if s.summaries == nil {
			s.summaries = make(map[string]*summaryStream)
		}
		part := s.summaries[n.ItemID]
		if part == nil {
			part = &summaryStream{}
			s.summaries[n.ItemID] = part
		}
		e.Kind, e.Text, e.Offset = core.EvReasoningDelta, n.Delta, part.Len()
		if part.Len() > 0 && n.SummaryIndex != part.index {
			e.Text = "\n\n" + e.Text
		}
		part.index = n.SummaryIndex
		part.WriteString(e.Text)
	case "item/agentMessage/delta":
		e.Kind, e.Text, e.Offset = core.EvTextDelta, n.Delta, s.offsets[n.ItemID]
		s.offsets[n.ItemID] += len(n.Delta)
	case "item/started", "item/completed":
		it := n.Item
		// 0.180 starts the outer review with this item. Keep its ID
		// for the ledger through turn/completed.
		if it.Type == "enteredReviewMode" && method == "item/started" {
			s.notify("turn/started", notification{Turn: turn{ID: n.TurnID, Items: []item{it}}})
			s.reviewID = n.TurnID
			return
		}
		e.ItemID = it.ID
		done := method == "item/completed"
		// Unified exec can finish a command long after its turn ended. Match
		// by call ID, even if another turn has since started.
		if it.Type == "commandExecution" && it.ID != "" {
			if done {
				delete(s.commands, it.ID)
			} else {
				if s.commands == nil {
					s.commands = make(map[string]bool)
				}
				s.commands[it.ID] = true
			}
			s.updateBusy()
		}
		switch {
		case done && (it.Type == "userMessage" || it.Type == "functionCallOutput"):
			s.confirm(e, it)
			return
		case done && it.Type == "agentMessage":
			delete(s.offsets, it.ID)
			if q := it.asyncQuestion(); q != nil {
				e.Kind, e.Request = core.EvRequest, q
				break
			}
			e.Kind, e.Text = core.EvMessage, it.Text
			if _, open := s.finals[n.TurnID]; open && it.finalAnswer() {
				s.finals[n.TurnID] = it.Text
			}
		case done && it.Type == "reasoning":
			e.Kind, e.Text = core.EvReasoning, strings.TrimSpace(strings.Join(it.Summary, "\n\n"))
			if part := s.summaries[it.ID]; part != nil {
				delete(s.summaries, it.ID)
				if e.Text == "" {
					e.Text = part.String()
				}
			}
			if e.Text == "" {
				return
			}
		case done && it.Type == "contextCompaction":
			s.usage.Last, s.usage.ContextTokens = nil, 0
			e.Kind = core.EvCompacted
		default:
			e.Tool = it.toolCall(done)
			if e.Tool == nil {
				return
			}
			e.Kind = core.EvToolStarted
			if done {
				e.Kind = core.EvToolCompleted
			}
		}
	case "thread/tokenUsage/updated":
		last := n.TokenUsage.Last
		s.usage.ContextTokens = last.TotalTokens
		s.usage.Last = nil
		if last.InputTokens != 0 || last.OutputTokens != 0 {
			s.usage.Last = &core.Tokens{Input: last.InputTokens, Cached: last.CachedInputTokens,
				CacheWrite: last.CacheWriteInputTokens, Output: last.OutputTokens, Reasoning: last.ReasoningOutputTokens}
		}
		s.usage.ContextWindow = n.TokenUsage.ModelContextWindow
		s.usageEvent(n.TurnID, false)
		return
	case "thread/status/changed":
		e.Kind = core.EvState
		switch n.Status.Type {
		case "active":
			s.active = true
			e.State = core.StateBusy
		case "idle":
			s.active = false
			e.State = core.StateIdle
		default:
			return
		}
	case "serverRequest/resolved":
		s.resolved(string(n.RequestID), nil)
		return
	case "thread/closed":
		s.exit(errors.New("codex unloaded the thread"))
		return
	case "error", "warning":
		e.Kind = core.EvNotice
		e.Text = n.Message
		if method == "error" {
			e.Text, e.Error = n.Error.Message, n.Error.Message
		}
	default:
		return
	}
	s.emit(e)
}

func (s *session) confirm(e core.Event, it item) {
	text, delegation := it.delegation()
	for k, sub := range s.inputs {
		if sub.Compact || sub.turn != e.TurnID {
			continue
		}
		if sub.Origin == core.OriginUser {
			if it.Type != "userMessage" || sub.clientID != it.ClientID {
				continue
			}
		} else if !delegation || text != sub.Text {
			continue
		}
		s.inputs = slices.Delete(s.inputs, k, k+1)
		e.Kind, e.Origin, e.Markers, e.Text = core.EvInput, sub.Origin, sub.Markers, sub.Text
		s.emit(e)
		sub.ack <- nil
		return
	}
}

// An interrupt can end a turn without withdrawing its approval.
func (s *session) clearRequests(thread string, turns ...string) {
	for id, r := range s.requests {
		if r.ThreadID == thread && (len(turns) == 0 || slices.Contains(turns, r.TurnID)) {
			s.resolved(id, nil)
		}
	}
}

func (s *session) failInputs(cause error) {
	for _, sub := range s.inputs {
		sub.ack <- cause
	}
	s.inputs = nil
}

func (s *session) reset() {
	s.reviewID, s.active = "", false
	clear(s.offsets)
	clear(s.summaries)
}

func (s *session) interrupted(cause error) {
	id := s.currentTurn()
	e := core.Event{Kind: core.EvTurnCompleted, TurnID: id, Outcome: core.OutcomeInterrupted, Text: s.finals[id]}
	s.latestTurn = ""
	clear(s.finals)
	for thread := range s.children {
		s.endChild(thread, "")
	}
	clear(s.children)
	s.background.Store(false)
	s.failInputs(cause)
	s.reset()
	for id := range s.requests {
		s.resolved(id, nil)
	}
	if e.TurnID != "" {
		s.emit(e)
	}
}

func oneLine(text string) string { return strings.Join(strings.Fields(text), " ") }

func (it item) toolCall(done bool) *core.ToolCall {
	c := &core.ToolCall{Name: it.Type}
	switch it.Type {
	case "commandExecution":
		c.Title = "Shell: " + it.Command
		c.Command, c.ExitCode, c.Output = it.Command, it.ExitCode, it.AggregatedOutput
	case "fileChange":
		paths := make([]string, len(it.Changes))
		for i, change := range it.Changes {
			paths[i] = change.Path
			// A declined or failed patch is a proposal, not an edit.
			if done && it.Status == "completed" {
				c.Changes = append(c.Changes, core.NewChange(change.Path, change.Kind.Type, change.Kind.MovePath, change.Diff))
			}
		}
		c.Title = "Edit: " + strings.Join(paths, ", ")
	case "mcpToolCall":
		c.Title = it.Server + "." + it.Tool
		var result struct {
			Content           []struct{ Text string }
			StructuredContent json.RawMessage
		}
		if it.Error.Message != "" {
			c.Output = it.Error.Message
		} else if json.Unmarshal(it.Result, &result) == nil {
			var lines []string
			for _, part := range result.Content {
				lines = append(lines, part.Text)
			}
			c.Output = strings.Join(lines, "\n")
			if strings.TrimSpace(c.Output) == "" && string(result.StructuredContent) != "null" {
				c.Output = string(result.StructuredContent)
			}
		}
	case "subAgentActivity":
		if it.Kind != "started" {
			return nil
		}
		c.Title = "Agent: " + it.AgentPath
	case "collabAgentToolCall":
		c.Title = map[string]string{
			"spawnAgent": "Spawn agent", "wait": "Wait for agents", "sendInput": "Send input",
			"resumeAgent": "Resume agent", "closeAgent": "Close agent", "sendMessage": "Send message",
			"followupTask": "Follow up with agent", "interruptAgent": "Interrupt agent", "listAgents": "List agents",
		}[it.Tool]
		if c.Title == "" {
			c.Title = it.Tool
		}
	case "dynamicToolCall":
		c.Title = strings.TrimPrefix(it.Namespace+"."+it.Tool, ".")
	case "webSearch":
		c.Title = "Search: " + it.Query
	case "imageView":
		c.Title = "View: " + it.Path
	case "imageGeneration":
		c.Title = "Generate image"
	case "sleep":
		c.Title = "Sleep"
	default:
		return nil
	}
	c.Title = oneLine(c.Title)
	if done {
		switch it.Status {
		case "declined":
			c.Status = "denied"
		case "failed", "interrupted":
			c.Status = "error"
		default:
			c.Status = "ok"
		}
	}
	return c.Preview()
}

type window struct {
	UsedPercent        float64
	WindowDurationMins int
	ResetsAt           int64
}

func limits(windows ...*window) []core.RateLimit {
	var result []core.RateLimit
	for _, w := range windows {
		if w == nil {
			continue
		}
		n := w.WindowDurationMins
		r := core.RateLimit{UsedPct: w.UsedPercent}
		switch {
		case n == 0:
		case n%1440 == 0:
			r.Name = fmt.Sprintf("%dd", n/1440)
		case n%60 == 0:
			r.Name = fmt.Sprintf("%dh", n/60)
		default:
			r.Name = fmt.Sprintf("%dm", n)
		}
		if w.ResetsAt > 0 {
			t := time.Unix(w.ResetsAt, 0)
			r.ResetsAt = &t
		}
		result = append(result, r)
	}
	return result
}

func (s *session) usageEvent(turnID string, instanceWide bool) {
	u := s.usage
	s.emit(core.Event{Kind: core.EvUsage, TurnID: turnID, Usage: &u, InstanceWide: instanceWide})
}
