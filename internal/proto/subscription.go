package proto

import (
	"encoding/json"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type subscription struct {
	topic string
	queue chan Packet
	stop  chan struct{}
	reset chan struct{}
	done  chan struct{}
}

// Caller holds s.mu. Keep the producer in p.subs until it exits so a new
// subscription can wait for it even after an explicit unsubscribe.
func (s *Server) unsubscribe(sub *subscription) <-chan struct{} {
	if sub == nil {
		return nil
	}
	delete(s.subscribers, sub)
	select {
	case <-sub.stop:
	default:
		close(sub.stop)
	}
	return sub.done
}
func (s *Server) broadcast(m Packet) {
	for sub := range s.subscribers {
		if sub.topic != m.Topic {
			continue
		}
		select {
		case sub.queue <- m:
		default:
			delete(s.subscribers, sub)
			close(sub.reset)
		}
	}
}

type deltaKey struct{ topic, item string }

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
	k := deltaKey{"thread/" + string(id), e.ItemID}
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
		p = Packet{T: "delta", Topic: k.topic, Item: k.item, Off: e.Offset, Text: e.Text}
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
		case core.EvMessage:
			delete(s.partial, deltaKey{e.Topic, event.Item})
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
	if m.Tail < 0 || m.Tail != 0 && m.Topic == "index" {
		p.send(control(Packet{T: "error", Topic: m.Topic, Error: &Error{"topic", "tail requires a thread and a positive count", "lumid"}}))
		return
	}
	s.mu.Lock()
	previous := s.unsubscribe(p.subs[m.Topic])
	s.mu.Unlock()
	sub := &subscription{topic: m.Topic, queue: make(chan Packet, 64),
		stop: make(chan struct{}), reset: make(chan struct{}), done: make(chan struct{})}
	var partial []Packet
	seq, snapshot, data, turn, err := s.Bus.Subscribe(m.Topic, m.Since, func() {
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
			partial = append(partial, Packet{T: "delta", Topic: m.Topic, Item: k.item, Text: string(text)})
		}
		s.subscribers[sub] = true
		p.subs[m.Topic] = sub
		s.mu.Unlock()
	})
	if err != nil {
		p.send(control(Packet{T: "error", Topic: m.Topic, Error: &Error{"topic", err.Error(), "lumid"}}))
		return
	}
	go func() {
		defer func() {
			s.mu.Lock()
			delete(s.subscribers, sub)
			if p.subs[m.Topic] == sub {
				delete(p.subs, m.Topic)
			}
			close(sub.done)
			s.mu.Unlock()
		}()
		if previous != nil {
			// Even a canceled replacement must wait so the next one cannot skip ahead.
			<-previous
		}
		defer func() {
			select {
			case <-sub.reset:
				p.enqueue(control(Packet{T: "reset", Topic: m.Topic}), sub.stop, nil)
			default:
			}
		}()
		select {
		case <-sub.stop:
			return
		case <-sub.reset:
			return
		default:
		}
		enqueue := func(m Packet) bool { return p.enqueue(control(m), sub.stop, sub.reset) }
		send := func(m Packet) bool {
			if m.T == "delta" {
				return sendDelta(m, enqueue)
			}
			if m.T == "ev" {
				m.Ev = wireEvent(m.Ev)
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
			case <-sub.reset:
				return
			case m := <-sub.queue:
				if !send(m) {
					return
				}
			}
		}
	}()
}
