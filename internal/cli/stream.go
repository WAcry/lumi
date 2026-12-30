package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/proto"
	"golang.org/x/term"
)

func logThread(out io.Writer, c *proto.Client, id string, follow bool) error {
	topic := "thread/" + id
	gen, err := c.Subscribe(topic, nil)
	if err != nil {
		return err
	}
	offsets := map[string]int{}
	var seq int64
	waiting := true
	printEvent := func(e core.Event) {
		text := e.Text
		switch {
		case e.Kind == core.EvNotice && e.Origin == core.OriginUser && e.Error != "":
			text = e.Text + " — " + e.Error
		case e.Error != "":
			text = e.Error
		case e.Tool != nil:
			text = e.Tool.Title + " " + e.Tool.Status
		case e.Request != nil:
			text = e.Request.ID + " " + e.Request.Title
		case e.Kind == core.EvTurnCompleted:
			text = string(e.Outcome)
		case e.Kind == core.EvState:
			text = string(e.State)
		case e.Kind == core.EvMessage && offsets[e.ItemID] > 0:
			if n := offsets[e.ItemID]; n < len(text) {
				fmt.Fprint(out, text[n:])
			}
			fmt.Fprintln(out)
			delete(offsets, e.ItemID)
			return
		}
		fmt.Fprintln(out, e.At.Local().Format("15:04:05"), e.Kind, text)
	}
	for {
		f, err := c.Next()
		if err != nil {
			return err
		}
		var p proto.Packet
		if err = json.Unmarshal(f.Data, &p); err != nil {
			return err
		}
		if p.Topic != "" && (p.Gen == nil || *p.Gen != gen) {
			continue
		}
		if p.Error != nil {
			return p.Error
		}
		if waiting && p.T != "snapshot" && p.T != "reset" {
			continue
		}
		switch p.T {
		case "snapshot":
			var events []core.Event
			if err = json.Unmarshal(p.Data, &events); err != nil {
				return err
			}
			for _, e := range events {
				printEvent(e)
			}
			seq = p.Seq
			waiting = p.More
			if !waiting && !follow {
				return nil
			}
			continue
		case "ev":
			if p.Seq == seq+1 {
				var e core.Event
				if err = json.Unmarshal(p.Ev, &e); err != nil {
					return err
				}
				printEvent(e)
				seq = p.Seq
				continue
			}
		case "delta":
			n := offsets[p.Item]
			if p.Off < n {
				continue
			}
			if p.Off == n {
				fmt.Fprint(out, p.Text)
				offsets[p.Item] += len(p.Text)
				continue
			}
		case "reset":
		default:
			continue
		}
		clear(offsets)
		waiting = true
		if gen, err = c.Subscribe(topic, nil); err != nil {
			return err
		}
	}
}
func terminal(out io.Writer, c *proto.Client, id core.ThreadID) error {
	var ch uint32
	if err := c.Call("term.open", proto.CommandArgs{Thread: id}, &ch); err != nil {
		return err
	}
	fd := int(os.Stdin.Fd())
	if term.IsTerminal(fd) {
		state, err := term.MakeRaw(fd)
		if err != nil {
			return err
		}
		defer term.Restore(fd, state)
		if cols, rows, err := term.GetSize(fd); err == nil {
			if err = c.Call("term.resize", proto.CommandArgs{Channel: ch, Cols: cols, Rows: rows}, nil); err != nil {
				return err
			}
		}
	}
	done := make(chan error, 2)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := os.Stdin.Read(buf)
			data := buf[:n]
			i := bytes.IndexByte(data, 0x1d)
			if i >= 0 {
				data = data[:i]
			}
			if len(data) > 0 {
				if writeErr := c.Keys(ch, data); writeErr != nil {
					done <- writeErr
					return
				}
			}
			if i >= 0 || err == io.EOF {
				done <- nil
				return
			}
			if err != nil {
				done <- err
				return
			}
		}
	}()
	go func() {
		for {
			f, err := c.Next()
			if err != nil {
				done <- err
				return
			}
			if f.Channel == 0 {
				var p proto.Packet
				if json.Unmarshal(f.Data, &p) == nil && p.Channel == ch && p.Error != nil {
					done <- p.Error
					return
				}
			}
			if f.Channel == ch {
				if _, err = out.Write(f.Data); err != nil {
					done <- err
					return
				}
			}
		}
	}()
	// This connection owns exactly one terminal. Closing it releases the channel.
	return <-done
}
