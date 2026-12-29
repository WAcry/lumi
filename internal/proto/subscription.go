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
	reset bool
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
		if sub.topic != m.Topic {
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

type deltaKey struct{ topic, item string }

func (s *Server) Delta(id core.ThreadID, e core.Event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := deltaKey{"thread/" + string(id), e.ItemID}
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
	if old := p.subs[m.Topic]; old != nil {
		s.unsubscribe(old)
	}
	sub := &subscription{topic: m.Topic, queue: make(chan Packet, 64), stop: make(chan struct{})}
	seq, snapshot, data, err := s.Bus.Subscribe(m.Topic, m.Since, func() {
		s.mu.Lock()
		s.subscribers[sub] = true
		s.mu.Unlock()
	})
	if err != nil {
		p.send(control(Packet{T: "error", Topic: m.Topic, Error: &Error{"topic", err.Error(), "lumid"}}))
		return
	}
	p.subs[m.Topic] = sub
	go func() {
		defer s.unsubscribe(sub)
		defer func() {
			select {
			case <-sub.stop:
				if sub.reset {
					p.send(control(Packet{T: "reset", Topic: m.Topic}))
				}
			default:
			}
		}()
		send := func(m Packet) bool {
			f := control(m)
			select {
			case <-p.done:
				return false
			case <-sub.stop:
				return false
			case p.high <- f:
				return true
			}
		}
		if snapshot && data != nil {
			if !send(Packet{T: "snapshot", Topic: m.Topic, Seq: seq, Data: ledger.JSON(data)}) {
				return
			}
		} else {
			var since int64
			if !snapshot {
				since = *m.Since
			}
			records, err := s.DB.Events(m.Topic, since, seq)
			if err != nil {
				send(Packet{T: "error", Topic: m.Topic, Error: &Error{"ledger", err.Error(), "lumid"}})
				return
			}
			if snapshot {
				// Page long logs at event boundaries, leaving space for the envelope.
				page := []json.RawMessage{}
				size := 0
				for _, e := range records {
					if size+len(e.Data) > MaxFrame-1024 && len(page) > 0 {
						if !send(Packet{T: "snapshot", Topic: m.Topic, Seq: e.Seq - 1, Data: ledger.JSON(page), More: true}) {
							return
						}
						page = nil
						size = 0
					}
					page = append(page, e.Data)
					size += len(e.Data) + 1
				}
				if !send(Packet{T: "snapshot", Topic: m.Topic, Seq: seq, Data: ledger.JSON(page)}) {
					return
				}
			} else {
				for _, e := range records {
					if !send(Packet{T: "ev", Topic: m.Topic, Seq: e.Seq, Ev: e.Data}) {
						return
					}
				}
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
