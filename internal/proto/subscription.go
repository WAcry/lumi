package proto

import (
	"encoding/json"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type subscription struct {
	topic          string
	gen            *int64
	queue          chan Packet
	stop           chan struct{}
	reset          bool
	includePending bool
}

func (s *Server) unsubscribe(sub *subscription) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.subscribers[sub] {
		delete(s.subscribers, sub)
		close(sub.stop)
	}
}
func (s *Server) broadcast(m Packet) {
	for sub := range s.subscribers {
		if sub.topic != m.Topic || m.T == "pending" && !sub.includePending {
			continue
		}
		select {
		case sub.queue <- m:
		default:
			delete(s.subscribers, sub)
			sub.reset = true
			close(sub.stop)
		}
	}
}

func (s *Server) Pending(id core.ThreadID, input *bus.PendingInput) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.broadcast(Packet{T: "pending", Topic: "thread/" + string(id), input: input})
}

type deltaKey struct {
	topic, item string
	reasoning   bool
}

func (s *Server) Clear(id core.ThreadID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	topic := "thread/" + string(id)
	for k := range s.partial {
		if k.topic == topic {
			delete(s.partial, k)
		}
	}
	for k := range s.deltas {
		if k.topic == topic {
			delete(s.deltas, k)
		}
	}
}

func (s *Server) Delta(id core.ThreadID, e core.Event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := deltaKey{"thread/" + string(id), e.ItemID, e.Kind == core.EvReasoningDelta}
	// Keep only unfinished text in memory. A fresh subscriber needs the
	// prefix too, otherwise its first nonzero offset would force a reset loop.
	if len(s.partial[k]) == e.Offset {
		s.partial[k] = append(s.partial[k], e.Text...)
	}
	p, ok := s.deltas[k]
	if ok && p.Off+len(p.Text) == e.Offset {
		p.Text += e.Text
	} else {
		if ok {
			s.broadcast(p)
		}
		p = Packet{T: "delta", Topic: k.topic, Item: k.item, Reasoning: k.reasoning, Off: e.Offset, Text: e.Text}
	}
	s.deltas[k] = p
	if s.timer == nil {
		s.timer = time.AfterFunc(25*time.Millisecond, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			for _, d := range s.deltas {
				s.broadcast(d)
			}
			clear(s.deltas)
			s.timer = nil
		})
	}
}
func (s *Server) Publish(e ledger.Record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.partial) > 0 {
		var event struct {
			Kind core.EventKind `json:"kind"`
			Item string         `json:"item"`
		}
		json.Unmarshal(e.Data, &event)
		switch event.Kind {
		case core.EvMessage, core.EvReasoning, core.EvRequest:
			delete(s.partial, deltaKey{e.Topic, event.Item, event.Kind == core.EvReasoning})
		case core.EvTurnCompleted, core.EvExited:
			for k := range s.partial {
				if k.topic == e.Topic {
					delete(s.partial, k)
				}
			}
		}
	}
	if len(s.deltas) > 0 {
		for k, p := range s.deltas {
			if k.topic == e.Topic {
				s.broadcast(p)
				delete(s.deltas, k)
			}
		}
	}
	s.broadcast(Packet{T: "ev", Topic: e.Topic, Seq: e.Seq, Ev: e.Data})
}

func (p *peer) subscribe(m Packet) {
	s := p.server
	fail := func(message string) {
		p.send(control(Packet{T: "error", Topic: m.Topic, Gen: m.Gen, Error: &Error{"topic", message, "lumid"}}))
	}
	if m.Gen == nil {
		fail("gen required")
		return
	}
	if m.Tail < 0 || m.Tail != 0 && m.Topic == "index" {
		fail("tail requires a thread and a positive count")
		return
	}
	if old := p.subs[m.Topic]; old != nil {
		s.unsubscribe(old)
	}
	sub := &subscription{topic: m.Topic, gen: m.Gen, queue: make(chan Packet, 64), stop: make(chan struct{}),
		includePending: m.IncludePending && m.Topic != "index"}
	var partial []Packet
	seq, snapshot, data, turn, err := s.Bus.Subscribe(m.Topic, m.Since, func(input *bus.PendingInput) {
		// A resumed client can have a stale bubble even when its durable
		// cursor is current. Send an explicit null if it was withdrawn.
		if sub.includePending && (input != nil || m.Since != nil) {
			partial = append(partial, Packet{T: "pending", Topic: m.Topic, input: input})
		}
		s.mu.Lock()
		for k, text := range s.partial {
			if k.topic != m.Topic {
				continue
			}
			// Flush pending bytes to existing subscribers before registering
			// this one, so its next live offset follows the captured prefix.
			if pending, ok := s.deltas[k]; ok {
				s.broadcast(pending)
				delete(s.deltas, k)
			}
			partial = append(partial, Packet{T: "delta", Topic: m.Topic, Item: k.item, Reasoning: k.reasoning, Text: string(text)})
		}
		s.subscribers[sub] = true
		s.mu.Unlock()
	})
	if err != nil {
		fail(err.Error())
		return
	}
	p.subs[m.Topic] = sub
	go func() {
		defer s.unsubscribe(sub)
		defer func() {
			select {
			case <-sub.stop:
				if sub.reset {
					p.send(control(Packet{T: "reset", Topic: m.Topic, Gen: sub.gen}))
				}
			default:
			}
		}()
		enqueue := func(m Packet) bool {
			// Broadcast packets are shared. Tag only this subscriber's wire copy.
			m.Gen = sub.gen
			f := control(m)
			select {
			case <-p.done:
				return false
			case <-sub.stop:
				return false
			case p.out <- f:
				return true
			}
		}
		send := func(m Packet) bool {
			if m.T == "delta" {
				return sendDelta(m, enqueue)
			}
			if m.T == "ev" {
				m.Ev = wireEvent(m.Ev)
			}
			if m.T == "pending" {
				m.Data = wireEvent(ledger.JSON(m.input))
			}
			return enqueue(m)
		}
		if snapshot && m.Topic == "index" {
			if !sendIndex(data, seq, send) {
				return
			}
		} else {
			var since int64
			if !snapshot {
				since = *m.Since
			} else if m.Tail > 0 {
				since = max(0, seq-m.Tail)
			}
			for {
				records, err := s.DB.Page(m.Topic, since, seq)
				if err != nil {
					send(Packet{T: "error", Topic: m.Topic, Error: &Error{"ledger", err.Error(), "lumid"}})
					return
				}
				if since < seq && (len(records) == 0 || records[0].Seq != since+1) {
					send(Packet{T: "reset", Topic: m.Topic})
					return
				}
				page := make([]json.RawMessage, 0, len(records))
				var first int64
				if len(records) > 0 {
					first = records[0].Seq
				}
				for _, e := range records {
					since = e.Seq
					if snapshot {
						page = append(page, wireEvent(e.Data))
					} else if !send(Packet{T: "ev", Topic: m.Topic, Seq: since, Ev: e.Data}) {
						return
					}
				}
				if snapshot && !send(Packet{T: "snapshot", Topic: m.Topic, First: first, Seq: since, Turn: turn, Data: ledger.JSON(page), More: since < seq}) {
					return
				}
				if since == seq {
					break
				}
			}
		}
		for _, prefix := range partial {
			if !send(prefix) {
				return
			}
		}
		for {
			select {
			case <-p.done:
				return
			case <-sub.stop:
				return
			case m := <-sub.queue:
				if !send(m) {
					return
				}
			}
		}
	}()
}
