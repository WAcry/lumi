// Package proto implements Lumi protocol over any full-duplex byte stream.
package proto

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const Version = "0.1.0"
const protocolVersion = 3
const MaxFrame = 1 << 20
const timeout = 30 * time.Second

type Frame struct {
	Channel uint32
	Data    []byte
}

func ReadFrame(r io.Reader) (Frame, error) {
	var h [8]byte
	if _, err := io.ReadFull(r, h[:4]); err != nil {
		return Frame{}, err
	}
	n := binary.BigEndian.Uint32(h[:4])
	if n < 4 || n > MaxFrame {
		return Frame{}, fmt.Errorf("invalid frame length %d", n)
	}
	if _, err := io.ReadFull(r, h[4:]); err != nil {
		return Frame{}, err
	}
	f := Frame{Channel: binary.BigEndian.Uint32(h[4:]), Data: make([]byte, n-4)}
	_, err := io.ReadFull(r, f.Data)
	return f, err
}
func WriteFrame(w io.Writer, f Frame) error {
	if len(f.Data) > MaxFrame-4 {
		return errors.New("frame exceeds 1 MiB")
	}
	p := make([]byte, len(f.Data)+8)
	binary.BigEndian.PutUint32(p, uint32(len(f.Data)+4))
	binary.BigEndian.PutUint32(p[4:], f.Channel)
	copy(p[8:], f.Data)
	for len(p) > 0 {
		n, err := w.Write(p)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		p = p[n:]
	}
	return nil
}

type Machine struct {
	ID   core.MachineID `json:"id"`
	Name string         `json:"name"`
	OS   string         `json:"os"`
	Arch string         `json:"arch"`
	Home string         `json:"home"`
}
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Layer   string `json:"layer"`
}

func (e *Error) Error() string { return e.Layer + ": " + e.Message }

type Packet struct {
	blob           []byte            // assembled binary payload, never encoded into JSON
	input          *bus.PendingInput // serialize only on the subscriber goroutine
	IncludePending bool              `json:"includePending,omitempty"`

	Turn      int             `json:"turn,omitempty"`
	More      bool            `json:"more,omitempty"`
	T         string          `json:"t"`
	ID        string          `json:"id,omitempty"`
	Op        string          `json:"op,omitempty"`
	Args      json.RawMessage `json:"args,omitempty"`
	OK        bool            `json:"ok"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     *Error          `json:"error,omitempty"`
	Views     []core.ThreadID `json:"views,omitempty"`
	Topic     string          `json:"topic,omitempty"`
	Gen       *int64          `json:"gen,omitempty"`
	Since     *int64          `json:"since,omitempty"`
	Tail      int64           `json:"tail,omitempty"`
	First     int64           `json:"first,omitempty"`
	Seq       int64           `json:"seq"`
	Ev        json.RawMessage `json:"ev,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	Item      string          `json:"item,omitempty"`
	Off       int             `json:"off"`
	Reasoning bool            `json:"reasoning,omitempty"`
	Text      string          `json:"text,omitempty"`
}
type Welcome struct {
	T        string  `json:"t"`
	Protocol int     `json:"protocol"`
	Server   string  `json:"server"`
	Machine  Machine `json:"machine"`
	Error    *Error  `json:"error,omitempty"`
}

func control(v any) Frame { return Frame{Data: ledger.JSON(v)} }

type stream struct {
	io.ReadWriteCloser
	done  chan struct{}
	once  sync.Once
	idle  *time.Timer
	limit time.Duration
}

func newStream(rw io.ReadWriteCloser, limit time.Duration) *stream {
	s := &stream{ReadWriteCloser: rw, done: make(chan struct{}), limit: limit}
	s.idle = time.AfterFunc(limit, func() { s.Close() })
	return s
}
func (s *stream) read() (Frame, error) {
	f, err := ReadFrame(s)
	if err == nil {
		s.idle.Reset(s.limit)
	}
	return f, err
}
func (s *stream) Close() error {
	s.once.Do(func() { s.idle.Stop(); close(s.done); s.ReadWriteCloser.Close() })
	return nil
}
