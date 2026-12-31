package proto

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Client answers heartbeats independently of calls and subscriptions.
// Use one reader (Call or Next) at a time. Unrelated frames survive a Call.
type Client struct {
	*stream
	Welcome    Welcome
	write      sync.Mutex
	frames     chan Frame
	pending    []Frame
	err        error
	generation atomic.Int64
}

func Connect(rw io.ReadWriteCloser) (*Client, error) {
	c := &Client{stream: newStream(rw, timeout), frames: make(chan Frame, 64)}
	device, _ := os.Hostname()
	if err := c.send(control(map[string]any{"t": "hello", "protocol": [2]int{protocolVersion, protocolVersion}, "client": "lumid-cli/" + Version, "device": device})); err != nil {
		return nil, err
	}
	f, err := c.read()
	if err == nil && f.Channel == 0 {
		err = json.Unmarshal(f.Data, &c.Welcome)
	}
	if err == nil && c.Welcome.Error != nil {
		err = c.Welcome.Error
	}
	if err == nil && (c.Welcome.T != "welcome" || c.Welcome.Protocol != protocolVersion) {
		err = errors.New("invalid welcome")
	}
	if err != nil {
		c.Close()
		return nil, err
	}
	go c.receive()
	return c, nil
}
func (c *Client) send(f Frame) error {
	c.write.Lock()
	defer c.write.Unlock()
	err := WriteFrame(c.stream, f)
	if err != nil {
		c.Close()
	}
	return err
}
func (c *Client) receive() {
	defer close(c.frames)
	defer c.Close()
	for {
		f, err := c.read()
		if err != nil {
			c.err = err
			return
		}
		if f.Channel == 0 {
			var msg struct {
				T string `json:"t"`
			}
			if err = json.Unmarshal(f.Data, &msg); err != nil {
				c.err = err
				return
			}
			if msg.T == "ping" {
				if c.err = c.send(control(map[string]string{"t": "pong"})); c.err != nil {
					return
				}
				continue
			}
		}
		select {
		case c.frames <- f:
		case <-c.done:
			c.err = io.EOF
			return
		}
	}
}
func (c *Client) next() (Frame, error) {
	f, ok := <-c.frames
	if !ok {
		return f, fmt.Errorf("disconnected (thread state unknown): %w", c.err)
	}
	return f, nil
}
func (c *Client) Next() (Frame, error) {
	if len(c.pending) == 0 {
		return c.next()
	}
	f := c.pending[0]
	c.pending = c.pending[1:]
	return f, nil
}

// Subscribe returns the generation to match before using any topic frames.
func (c *Client) Subscribe(topic string, since *int64) (int64, error) {
	gen := c.generation.Add(1)
	return gen, c.send(control(Packet{T: "sub", Topic: topic, Since: since, Gen: &gen}))
}

// Index subscribes and joins both arrays from all snapshot pages.
func (c *Client) Index() (bus.Index, error) {
	var x bus.Index
	gen, err := c.Subscribe("index", nil)
	if err != nil {
		return x, err
	}
	for {
		f, err := c.next()
		if err != nil {
			return x, err
		}
		var p Packet
		if f.Channel == 0 {
			if err := json.Unmarshal(f.Data, &p); err != nil {
				return x, err
			}
		}
		if p.Topic != "index" {
			c.pending = append(c.pending, f)
			continue
		}
		if p.Gen == nil || *p.Gen != gen {
			continue
		}
		if p.Error != nil {
			return x, p.Error
		}
		if p.T != "snapshot" {
			return x, errors.New("index snapshot interrupted")
		}
		var page bus.Index
		if err := json.Unmarshal(p.Data, &page); err != nil {
			return x, err
		}
		x.Threads = append(x.Threads, page.Threads...)
		x.Inbox = append(x.Inbox, page.Inbox...)
		if !p.More {
			return x, nil
		}
	}
}

// Request expands an abbreviated inbox entry using the live request.
func (c *Client) Request(key string) (core.Request, error) {
	var detail strings.Builder
	for {
		var page RequestPage
		if err := c.Call("request.read", CommandArgs{Request: key, Offset: detail.Len()}, &page); err != nil {
			return core.Request{}, err
		}
		detail.WriteString(page.Request.Detail)
		if page.Next == 0 {
			page.Request.ID = key
			page.Request.Detail = detail.String()
			return page.Request, nil
		}
		if page.Next != detail.Len() || page.Request.Detail == "" {
			return core.Request{}, errors.New("incomplete request details")
		}
	}
}

func (c *Client) Call(op string, args, result any) error {
	return c.CallID(string(core.NewMessageID()), op, args, result)
}
func (c *Client) CallID(id, op string, args, result any) error {
	if err := c.send(control(Packet{T: "cmd", ID: id, Op: op, Args: ledger.JSON(args)})); err != nil {
		return err
	}
	for {
		f, err := c.next()
		if err != nil {
			return err
		}
		var p Packet
		if f.Channel == 0 {
			if err = json.Unmarshal(f.Data, &p); err != nil {
				return err
			}
		}
		if p.T == "res" && p.ID == id {
			if p.Error != nil {
				return p.Error
			}
			if result != nil {
				return json.Unmarshal(p.Result, result)
			}
			return nil
		}
		c.pending = append(c.pending, f)
	}
}
