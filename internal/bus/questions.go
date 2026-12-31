package bus

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func blocking(t Thread) bool {
	return slices.ContainsFunc(t.Requests, func(q core.Request) bool { return !q.Async })
}

func (c *change) canAnswer(t Thread) bool {
	for _, m := range c.Pending {
		if m.To != t.ID || m.State != ledger.Stored || m.Kind != "question" {
			continue
		}
		sender := c.thread(m.From)
		if sender.Root == t.Root && sender.State == ledger.Running && slices.ContainsFunc(sender.Requests, func(q core.Request) bool {
			return !q.Async && string(m.From)+"/"+q.ID == m.Request
		}) {
			return true
		}
	}
	return false
}

func questionText(q core.Request) string {
	var lines []string
	if q.Agent != "" {
		lines = append(lines, "From subagent "+q.Agent)
	}
	for i, question := range q.Questions {
		title := question.Text
		if question.Multi {
			title += " (select all that apply)"
		}
		if len(q.Questions) > 1 {
			title = fmt.Sprintf("%d. %s", i+1, title)
		}
		lines = append(lines, title)
		for _, option := range question.Options {
			line := "- " + option.Label
			if option.Description != "" {
				line += " — " + option.Description
			}
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

func privateQuestion(q core.Request) bool {
	return slices.ContainsFunc(q.Questions, func(v core.Question) bool { return v.Secret })
}

// Invite the threads that actually assigned the work. Snapshot them when
// the question is asked: a later reply or new task can't change who saw it.
func (c *change) ask(t Thread, q core.Request) core.Request {
	if q.Kind != core.RequestQuestion || len(q.Questions) == 0 || privateQuestion(q) {
		return q
	}
	for _, m := range c.Pending {
		if m.To != t.ID || m.State != ledger.InContext || m.From == t.ID ||
			!(m.NeedsReply || m.From == t.Parent && m.Kind == "message") ||
			c.thread(m.From).State == ledger.Stopped || slices.Contains(q.Responders, m.From) {
			continue
		}
		q.Responders = append(q.Responders, m.From)
		c.store(Message{From: t.ID, To: m.From, Kind: "question", Steer: true,
			Request: string(t.ID) + "/" + q.ID, Text: questionText(q)})
	}
	return q
}

func removeRequest(t *Thread, q *core.Request) *core.Request {
	for i, pending := range t.Requests {
		if pending.ID == q.ID {
			t.Requests = slices.Delete(slices.Clone(t.Requests), i, i+1)
			return &pending
		}
	}
	return q
}

// A user or another responder may answer while a recipient is held, or
// the harness may withdraw the request. Drop any notification still queued.
func (c *change) cancelStaleQuestions() {
	for i, m := range c.Pending {
		if m.Kind != "question" || m.State != ledger.Stored {
			continue
		}
		if !slices.ContainsFunc(c.thread(m.From).Requests, func(q core.Request) bool {
			return string(m.From)+"/"+q.ID == m.Request
		}) {
			c.settle(i, "withdrawn")
		}
	}
}

func (b *Bus) Resolve(ctx context.Context, key string, r core.Resolution, answers []string) error {
	_, err := b.ResolveCommand(ctx, key, r, answers, "")
	return err
}

// ResolveCommand reports whether the command receipt was committed with
// the answer. Native RPCs return their result after the bus transaction.
func (b *Bus) ResolveCommand(ctx context.Context, key string, r core.Resolution, answers []string, cmd string) (bool, error) {
	r.By, r.Attribution = "", ""
	return b.resolve(ctx, User, key, r, answers, cmd)
}

func (b *Bus) Answer(ctx context.Context, from ID, key string, answers []string) error {
	_, err := b.resolve(ctx, from, key, core.Resolution{By: from, Allow: true}, answers, "")
	return err
}

// A synchronous request owns one native RPC. Reserve it under the bus lock,
// then let the session handle the call without blocking event delivery.
// Async answers are regular durable deliveries, claimed in the same commit.
func (b *Bus) resolve(ctx context.Context, from ID, key string, r core.Resolution, answers []string, cmd string) (bool, error) {
	thread, qid, _ := strings.Cut(key, "/")
	id := ID(thread)
	var l *live
	err := b.update(func(c *change) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		t := c.thread(id)
		i := slices.IndexFunc(t.Requests, func(q core.Request) bool { return q.ID == qid })
		if i < 0 {
			return errors.New("request not pending")
		}
		q := t.Requests[i]
		if from != User {
			if q.Kind != core.RequestQuestion {
				return errors.New("only the user can approve actions")
			}
			if !slices.Contains(q.Responders, from) || c.thread(from).State == ledger.Stopped {
				return errors.New("this question wasn't addressed to you")
			}
			role := "the requesting agent"
			if t.Parent == from {
				role = "your parent agent"
			}
			r.Attribution = fmt.Sprintf("Answered by %s, %s (%s).", role, c.thread(from).Harness.DisplayName(), from)
		}
		if q.Kind == core.RequestQuestion {
			if r.Answers == nil {
				if len(answers) != len(q.Questions) {
					return fmt.Errorf("provide %d answers in question order", len(q.Questions))
				}
				r.Answers = map[string]string{}
				for i, a := range answers {
					r.Answers[q.Questions[i].ID] = a
				}
			} else {
				r.Answers = maps.Clone(r.Answers)
			}
			for i, field := range q.Questions {
				if strings.TrimSpace(r.Answers[field.ID]) == "" {
					return fmt.Errorf("answer %d is empty", i+1)
				}
			}
			if q.Async {
				if privateQuestion(q) {
					return errors.New("private questions require a synchronous request")
				}
				c.cmd, c.result = cmd, true
				return c.answerAsync(t, q, key, from, r)
			}
		}
		l = b.live[id]
		if l == nil || l.resolving[qid] {
			return errors.New("request not pending")
		}
		c.after = append(c.after, func() { l.resolving[qid] = true })
		return nil
	})
	if err != nil || l == nil {
		return err == nil && cmd != "", err
	}
	err = l.session.Resolve(ctx, qid, r)
	if err != nil {
		b.mu.Lock()
		delete(l.resolving, qid)
		b.mu.Unlock()
	}
	return false, err
}

func (c *change) answerAsync(t Thread, q core.Request, key string, from ID, r core.Resolution) error {
	m := Message{From: from, To: t.ID, Kind: "answer", Request: key, Steer: true}
	var lines []string
	for _, field := range q.Questions {
		answer := r.Answers[field.ID]
		question := field.Text
		if q.Agent != "" {
			question = "Relay this answer to your subagent " + q.Agent + ". " + question
		}
		lines = append(lines, question+"\n"+answer)
		if from == User {
			m.Answers = append(m.Answers, core.Answer{ID: field.ID, Question: question, Answer: answer})
		}
	}
	m.Text = strings.Join(lines, "\n\n")
	if len(m.Text) > MaxMessage {
		return errors.New("answer exceeds 256 KiB")
	}
	if from == User {
		c.userInput(&t)
	}
	removeRequest(&t, &q)
	c.put(t)
	c.record(t.ID, core.Event{Kind: core.EvRequestResolved, Request: &q, Resolution: &r})
	c.store(m)
	return nil
}
