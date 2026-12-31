package proto

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Reserve room for the packet envelope and page delimiters, as in ledger.Page.
const pageLimit = MaxFrame - 1024

// Descriptions are unbounded and can dwarf the catalog. Send a preview
// while typing, and the full entry when inspecting an individual name.
type capabilityPage struct {
	core.Listing
	Next int `json:"next,omitempty"`
}

func listPage(list core.Listing, name string, offset int) (capabilityPage, error) {
	if offset < 0 {
		return capabilityPage{}, errors.New("invalid capability offset")
	}
	page := capabilityPage{Listing: core.Listing{Items: []core.Capability{}, Partial: list.Partial}}
	limit := 384
	if name != "" {
		limit = 64 << 10
	}
	remaining := pageLimit - 128
	for i := offset; i < len(list.Items); i++ {
		item := list.Items[i]
		if name != "" && item.Name != name {
			continue
		}
		if len(item.Description) > limit {
			item.Description = item.Description[:prefixLen(item.Description, limit)] + "…"
		}
		data, err := json.Marshal(item)
		if err != nil {
			return capabilityPage{}, err
		}
		remaining -= len(data) + 1
		if remaining < 0 {
			if len(page.Items) == 0 {
				return capabilityPage{}, errors.New("capability exceeds frame limit")
			}
			page.Next = i
			break
		}
		page.Items = append(page.Items, item)
	}
	return page, nil
}

// The live request is authoritative. In particular, neither an inbox
// preview nor a trimmed history event is enough to approve an action.
type RequestPage struct {
	Request core.Request `json:"request"`
	Next    int          `json:"next,omitempty"`
}

func (s *Server) requestPage(key string, offset int) (RequestPage, error) {
	thread, id, ok := strings.Cut(key, "/")
	if !ok || id == "" {
		return RequestPage{}, errors.New("invalid request id")
	}
	t, _, err := s.Bus.Lookup(core.ThreadID(thread))
	if err != nil {
		return RequestPage{}, err
	}
	for _, q := range t.Requests {
		if q.ID != id {
			continue
		}
		if offset < 0 || offset > len(q.Detail) || offset > 0 && (offset == len(q.Detail) || !utf8.RuneStart(q.Detail[offset])) {
			return RequestPage{}, errors.New("invalid request offset")
		}
		// The title, options and other fields travel on every page.
		// Reserve up to six bytes per detail byte for JSON escaping.
		page := RequestPage{Request: q}
		page.Request.Detail = ""
		room := (pageLimit - len(ledger.JSON(page))) / 6
		if room < utf8.UTFMax {
			return RequestPage{}, errors.New("request metadata exceeds the frame limit")
		}
		end := prefixLen(q.Detail, min(len(q.Detail), offset+room))
		page.Request.Detail = q.Detail[offset:end]
		if end < len(q.Detail) {
			page.Next = end
		}
		return page, nil
	}
	return RequestPage{}, errors.New("request not pending")
}

type History struct {
	First  int64             `json:"first"`
	Seq    int64             `json:"seq"`
	Anchor int64             `json:"anchor,omitempty"`
	Events []json.RawMessage `json:"events"`
}

func (s *Server) history(op string, a CommandArgs) (History, error) {
	page := History{Events: []json.RawMessage{}}
	if a.Limit <= 0 {
		return page, errors.New("positive limit required")
	}
	if _, _, err := s.Bus.Lookup(a.Thread); err != nil {
		return page, err
	}
	topic := "thread/" + string(a.Thread)
	cursor := a.Before
	var newer []ledger.Record
	var err error
	if op == "thread.around" {
		switch {
		case a.Seq > 0 && a.Message == "" && a.Request == "":
			page.Anchor = a.Seq
		case a.Seq == 0 && a.Message != "" && a.Request == "":
			page.Anchor, err = s.DB.ContextSeq(a.Thread, a.Message)
		case a.Seq == 0 && a.Message == "" && a.Request != "":
			page.Anchor, err = s.DB.RequestSeq(a.Thread, a.Request)
		default:
			return page, errors.New("specify a message, request or positive seq")
		}
		if err != nil {
			return page, err
		}
		cursor = page.Anchor + 1
		newer, err = s.DB.After(topic, page.Anchor, a.Limit-1)
		if err != nil {
			return page, err
		}
	} else if cursor <= 0 {
		return page, errors.New("positive before required")
	}
	older, err := s.DB.Before(topic, cursor, a.Limit)
	if err != nil {
		return page, err
	}
	if op == "thread.around" && (len(older) == 0 || older[0].Seq != page.Anchor) {
		return page, errors.New("event not found in this thread")
	}
	// Grow outwards from the anchor. Stop each side independently at the
	// frame boundary, never skipping a large event to include a smaller one.
	var right []json.RawMessage
	room := pageLimit
	for len(page.Events)+len(right) < a.Limit && (len(older) > 0 || len(newer) > 0) {
		left := len(newer) == 0 || len(older) > 0 && len(page.Events) <= len(right)+1
		side := &newer
		if left {
			side = &older
		}
		e := (*side)[0]
		raw := wireEvent(e.Data)
		if len(raw) > room {
			*side = nil
			continue
		}
		room -= len(raw) + 1
		*side = (*side)[1:]
		if left {
			page.First = e.Seq
			page.Events = append(page.Events, raw)
		} else {
			right = append(right, raw)
		}
		page.Seq = max(page.Seq, e.Seq)
	}
	slices.Reverse(page.Events)
	page.Events = append(page.Events, right...)
	return page, nil
}

func sendIndex(index bus.Index, seq int64, send func(Packet) bool) bool {
	type page struct {
		Threads []json.RawMessage `json:"threads"`
		Inbox   []json.RawMessage `json:"inbox"`
	}
	data := page{[]json.RawMessage{}, []json.RawMessage{}}
	size := 0
	flush := func(more bool) bool {
		ok := send(Packet{T: "snapshot", Topic: "index", Seq: seq, Data: ledger.JSON(data), More: more})
		data = page{[]json.RawMessage{}, []json.RawMessage{}}
		size = 0
		return ok
	}
	add := func(dst *[]json.RawMessage, v any) bool {
		raw := wireEvent(ledger.JSON(v))
		if size > 0 && size+len(raw)+1 > pageLimit && !flush(true) {
			return false
		}
		*dst = append(*dst, raw)
		size += len(raw) + 1
		return true
	}
	for _, summary := range index.Threads {
		if !add(&data.Threads, summary) {
			return false
		}
	}
	for _, attention := range index.Inbox {
		if !add(&data.Inbox, attention) {
			return false
		}
	}
	return flush(false)
}

// Only the wire copy is shortened. Snapshots, replay and live events must
// all be readable even if the original event alone is larger than a frame.
func wireEvent(raw json.RawMessage) json.RawMessage {
	if len(raw) <= pageLimit {
		return raw
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil || obj == nil {
		return ledger.JSON(map[string]bool{"truncated": true})
	}
	obj["truncated"] = true
	trimFields(obj)
	data := ledger.JSON(obj)
	if len(data) > pageLimit {
		// A large collection of small fields can still exceed the limit.
		for key, v := range obj {
			switch v.(type) {
			case []any, map[string]any:
				delete(obj, key)
			}
		}
		data = ledger.JSON(obj)
	}
	return data
}

func trimFields(v any) any {
	switch x := v.(type) {
	case string:
		if len(x) > 8192 {
			return x[:prefixLen(x, 8192)] + "…"
		}
	case map[string]any:
		for k, item := range x {
			x[k] = trimFields(item)
		}
	case []any:
		x = x[:min(len(x), 32)]
		for i, item := range x {
			x[i] = trimFields(item)
		}
		return x
	}
	return v
}

func prefixLen(s string, n int) int {
	for n < len(s) && !utf8.RuneStart(s[n]) {
		n--
	}
	return n
}

// A JSON-escaped byte takes at most six bytes. Split long prefixes and
// deltas without losing bytes or changing the offsets used for resumption.
func sendDelta(p Packet, send func(Packet) bool) bool {
	const chunk = pageLimit / 6
	for len(p.Text) > chunk {
		part := p
		n := prefixLen(p.Text, chunk)
		part.Text = p.Text[:n]
		if !send(part) {
			return false
		}
		p.Text = p.Text[n:]
		p.Off += n
	}
	return send(p)
}
