package codex

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

type wireError struct{ Message string }

type turn struct {
	ID, Status string
	Items      []item
	Error      wireError
}

// A subset of the v2 ThreadItem union. Content, Output and Result have
// different shapes depending on the item type.
type item struct {
	Type, ID, Status, Text    string
	ClientID, Namespace, Kind string
	Content, Output, Result   json.RawMessage
	Command, AggregatedOutput string
	Changes                   []struct{ Path string }
	Server, Tool, Query, Path string
	Error                     wireError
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

type notification struct {
	ThreadID, TurnID, ItemID string
	Turn                     turn
	Item                     item
	Delta, Message           string
	Error                    wireError
	Status                   struct{ Type string }
	RequestID                json.RawMessage
	ThreadSettings           nativeSettings
	TokenUsage               struct {
		Last               struct{ TotalTokens int64 }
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
		"item/agentMessage/delta", "thread/tokenUsage/updated", "account/rateLimits/updated",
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
	} else if s := i.sessions[n.ThreadID]; s != nil {
		s.notify(msg.Method, n)
	}
}

func (s *session) notify(method string, n notification) {
	e := core.Event{TurnID: n.TurnID, ItemID: n.ItemID}
	// turn/started has an empty items array. For an unclaimed turn the
	// first item distinguishes a TUI message from an autonomous goal.
	if s.pendingStart {
		switch method {
		case "item/started", "item/completed":
			if n.TurnID == s.turn {
				s.beginTurn(n.Item)
			}
		case "item/agentMessage/delta", "turn/completed", "error":
			s.beginTurn(item{})
		}
	}
	switch method {
	case "item/commandExecution/outputDelta", "item/commandExecution/terminalInteraction":
		if s.turn == "" && s.commands[n.ItemID] {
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
		s.turn = n.Turn.ID
		s.pendingStart = true
		for k, sub := range s.inputs {
			if !sub.command || (sub.turn != "" && sub.turn != s.turn) {
				continue
			}
			s.beginTurn(item{})
			s.inputs = slices.Delete(s.inputs, k, k+1)
			for _, id := range sub.Markers {
				if err := os.WriteFile(s.receipt(id), []byte("confirmed"), 0600); err != nil {
					sub.ack <- err
					return
				}
			}
			s.emit(core.Event{Kind: core.EvInput, Origin: sub.Origin, Text: sub.Text, Markers: sub.Markers, TurnID: s.turn})
			sub.ack <- nil
			return
		}
		if len(n.Turn.Items) > 0 {
			s.beginTurn(n.Turn.Items[0])
		}
		return
	case "turn/completed":
		e.Kind, e.TurnID, e.Text, e.Error = core.EvTurnCompleted, n.Turn.ID, s.last, n.Turn.Error.Message
		for _, it := range n.Turn.Items {
			if it.Type == "agentMessage" {
				e.Text = it.Text
			}
		}
		switch n.Turn.Status {
		case "completed":
			e.Outcome = core.OutcomeDone
		case "interrupted":
			e.Outcome = core.OutcomeInterrupted
		default:
			e.Outcome = core.OutcomeFailed
		}
		s.reset(e.TurnID, errors.New("codex turn ended before input was confirmed"))
	case "item/agentMessage/delta":
		e.Kind, e.Text, e.Offset = core.EvTextDelta, n.Delta, s.offsets[n.ItemID]
		s.offsets[n.ItemID] += len(n.Delta)
	case "item/started", "item/completed":
		it := n.Item
		// 0.180 starts the outer review with this item, even for a TUI
		// review. Keep its ID for the ledger through turn/completed.
		if it.Type == "enteredReviewMode" && method == "item/started" {
			s.notify("turn/started", notification{Turn: turn{ID: n.TurnID, Items: []item{it}}})
			s.reviewID = n.TurnID
			return
		}
		e.ItemID = it.ID
		done := method == "item/completed"
		// Unified exec can complete a PTY long after its turn ended. Match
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
			s.background.Store(len(s.commands) != 0)
		}
		switch {
		case done && (it.Type == "userMessage" || it.Type == "functionCallOutput"):
			s.confirm(e, it)
			return
		case done && it.Type == "agentMessage":
			delete(s.offsets, it.ID)
			e.Kind, e.Text, s.last = core.EvMessage, it.Text, it.Text
		case done && it.Type == "contextCompaction":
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
		s.usage.ContextTokens = n.TokenUsage.Last.TotalTokens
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

func (s *session) beginTurn(it item) {
	if !s.pendingStart {
		return
	}
	s.pendingStart = false
	// A concurrent Lumi steer can share the TUI turn id. Only the
	// client message id establishes ownership of a userMessage.
	for _, sub := range s.inputs {
		if sub.turn != s.turn && !(sub.command && sub.turn == "") {
			continue
		}
		if it.Type == "userMessage" && (sub.Origin != core.OriginUser || sub.clientID != it.ClientID) {
			continue
		}
		s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: s.turn, Origin: sub.Origin})
		return // item/completed confirms Lumi deliveries.
	}
	if it.Type != "userMessage" {
		s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: s.turn, Origin: core.OriginSelf})
		return
	}
	s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: s.turn, Origin: core.OriginUser})
	s.native(it)
}

// native records a person's message typed in another client, such as the
// Codex TUI, once per item id. It may open a turn or steer a running one.
func (s *session) native(it item) {
	if it.ID == "" || s.seen[it.ID] {
		return
	}
	var parts []struct{ Type, Text string }
	if json.Unmarshal(it.Content, &parts) != nil {
		return
	}
	var text []string
	for _, part := range parts {
		if part.Type == "text" {
			text = append(text, part.Text)
		}
	}
	s.mark(it.ID)
	s.emit(core.Event{Kind: core.EvInput, TurnID: s.turn, ItemID: it.ID, Origin: core.OriginUser, Text: strings.Join(text, "\n")})
}

func (s *session) mark(id string) {
	if id == "" {
		return
	}
	if s.seen == nil {
		s.seen = make(map[string]bool)
	}
	s.seen[id] = true
}

func (s *session) confirm(e core.Event, it item) {
	text, delegation := it.delegation()
	for k, sub := range s.inputs {
		if sub.command || sub.turn != e.TurnID {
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
		s.mark(it.ID)
		e.Kind, e.Origin, e.Markers, e.Text = core.EvInput, sub.Origin, sub.Markers, sub.Text
		s.emit(e)
		sub.ack <- nil
		return
	}
	// Not Lumi's: a steer typed in the TUI while the turn was running.
	if it.Type != "userMessage" || s.reviewID != "" || s.turn == "" || e.TurnID != s.turn {
		return
	}
	if !slices.ContainsFunc(s.inputs, func(sub *submission) bool {
		return sub.clientID != "" && sub.clientID == it.ClientID
	}) {
		s.native(it)
	}
}

func (s *session) reset(turnID string, cause error) {
	s.inputs = slices.DeleteFunc(s.inputs, func(sub *submission) bool {
		if turnID != "" && sub.turn != turnID {
			return false
		}
		sub.ack <- cause
		return true
	})
	for id := range s.requests {
		s.resolved(id, nil)
	}
	s.turn, s.last, s.active = "", "", false
	s.reviewID = ""
	clear(s.offsets)
	clear(s.seen)
}

func (s *session) interrupted(cause error) {
	s.beginTurn(item{})
	e := core.Event{Kind: core.EvTurnCompleted, TurnID: s.turn, Outcome: core.OutcomeInterrupted, Text: s.last}
	s.reset("", cause)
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
		c.Output = it.AggregatedOutput
	case "fileChange":
		paths := make([]string, len(it.Changes))
		for i, change := range it.Changes {
			paths[i] = change.Path
		}
		c.Title = "Edit: " + strings.Join(paths, ", ")
	case "mcpToolCall":
		c.Title = it.Server + "." + it.Tool
		var result struct{ Content []struct{ Text string } }
		if it.Error.Message != "" {
			c.Output = it.Error.Message
		} else if json.Unmarshal(it.Result, &result) == nil {
			var lines []string
			for _, part := range result.Content {
				lines = append(lines, part.Text)
			}
			c.Output = strings.Join(lines, "\n")
		}
	case "dynamicToolCall", "collabAgentToolCall":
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
	const tail = 4096
	if len(c.Output) > tail {
		c.Output = c.Output[len(c.Output)-tail:]
		for !utf8.RuneStart(c.Output[0]) {
			c.Output = c.Output[1:]
		}
	}
	return c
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
