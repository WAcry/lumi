package proto

import (
	"encoding/json"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/ledger"
)

// Reserve room for the packet envelope and page delimiters, as in ledger.Page.
const pageLimit = MaxFrame - 1024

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
