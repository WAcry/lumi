package proto

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func putImage(t *testing.T, c *Client, id, name string, data []byte) Packet {
	t.Helper()
	sum := sha256.Sum256(data)
	must(t, c.send(control(Packet{T: "cmd", Op: "blob.put", ID: id, Args: ledger.JSON(upload{Name: name, Size: len(data), SHA256: hex.EncodeToString(sum[:])})})))
	for len(data) > 0 {
		n := min(MaxFrame-4, len(data))
		must(t, c.send(Frame{BlobChannel, data[:n]}))
		data = data[n:]
	}
	p := next(t, c)
	if p.ID != id || p.T != "res" {
		t.Fatal(p)
	}
	return p
}

func TestBinaryUploadAndExpiration(t *testing.T) {
	opened := make(chan *fake.Session, 1)
	s := setupWithSession(t, func(session *fake.Session) core.Session { opened <- session; return session })
	c := connect(t, s)
	var buf bytes.Buffer
	must(t, png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 1, 1))))
	body := append(buf.Bytes(), make([]byte, MaxFrame)...)
	put := func(id string) ledger.Blob {
		p := putImage(t, c, id, "../original.PNG", body)
		if p.Error != nil {
			t.Fatal(p.Error)
		}
		var blob ledger.Blob
		must(t, json.Unmarshal(p.Result, &blob))
		if blob.ID == "" || !filepath.IsAbs(blob.Path) || filepath.Dir(blob.Path) != s.DB.BlobDir || filepath.Ext(blob.Path) != ".PNG" {
			t.Fatal(blob)
		}
		data, err := os.ReadFile(blob.Path)
		must(t, err)
		if !bytes.Equal(data, body) {
			t.Fatal("different bytes")
		}
		return blob
	}
	used, unused, draft := put("used"), put("unused"), put("draft")
	if put("used") != used || used == unused {
		t.Fatal("upload retry changed blob")
	}
	parts := []core.Part{{Kind: core.PartImage, ID: used.ID, Name: "photo.png"}}
	var id core.ThreadID
	must(t, c.Call("thread.create", map[string]any{"parts": parts}, &id))
	session := <-opened
	session.Emit(core.Event{Kind: core.EvReady})
	in := <-session.Inputs
	if in.Text != "[image: photo.png]" || len(in.Parts) != 1 || in.Parts[0].Path != used.Path {
		t.Fatal(in)
	}
	args := map[string]any{"to": id, "parts": []core.Part{{Kind: core.PartImage, Path: used.Path, Name: "again.png"}}}
	must(t, c.Call("thread.send", args, nil))
	session.Emit(core.Event{Kind: core.EvInput, Markers: in.Markers, Origin: core.OriginUser})
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	again := <-session.Inputs
	check := func(after time.Duration, blob ledger.Blob, want bool) {
		t.Helper()
		must(t, s.Bus.CleanBlobs(time.Now().Add(after)))
		_, err := os.Stat(blob.Path)
		if want && err != nil || !want && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(blob, after, err)
		}
	}
	draftParts := []core.Part{{Kind: core.PartImage, ID: draft.ID, Name: "draft.png"}}
	var version string
	must(t, c.Call("draft.put", map[string]any{"thread": id, "parts": draftParts}, &version))
	check(23*time.Hour, unused, true)
	check(25*time.Hour, unused, false)
	check(8*24*time.Hour, used, true)
	check(8*24*time.Hour, draft, true)
	must(t, c.Call("draft.put", map[string]any{"thread": id, "version": "stale", "parts": []core.Part{}}, nil))
	check(8*24*time.Hour, draft, true)
	must(t, c.Call("draft.put", map[string]any{"thread": id, "version": version, "parts": []core.Part{}}, nil))
	must(t, c.Call("prefs.put", map[string]any{"key": "composer.uploads", "value": map[string]any{"parts": draftParts}}, nil))
	check(8*24*time.Hour, draft, true)
	must(t, c.Call("prefs.put", map[string]any{"key": "composer.uploads", "value": map[string]any{"parts": []core.Part{}}}, nil))
	for _, key := range []string{"composer.new:project1", "composer.uploads:project2"} {
		must(t, c.Call("prefs.put", map[string]any{"key": key, "value": map[string]any{"parts": draftParts}}, nil))
		check(8*24*time.Hour, draft, true)
		must(t, c.Call("prefs.put", map[string]any{"key": key, "value": map[string]any{"parts": []core.Part{}}}, nil))
	}
	check(8*24*time.Hour, draft, false)
	session.Emit(core.Event{Kind: core.EvInput, Markers: again.Markers, Origin: core.OriginUser})
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	check(365*24*time.Hour, used, true)
	must(t, c.Call("thread.send", args, nil))
	if err := c.Call("thread.send", map[string]any{"to": id, "parts": draftParts}, nil); err == nil {
		t.Fatal("expired image accepted")
	}
}

func TestBadUpload(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	if p := putImage(t, c, "bad", "file.jpg", []byte("no image")); p.Error == nil {
		t.Fatal("accepted non-image")
	}
	for _, size := range []int{0, maxBlob + 1, 2, 1} {
		must(t, c.send(control(Packet{T: "cmd", Op: "blob.put", ID: "bad-size", Args: ledger.JSON(upload{Name: "x.jpg", Size: size, SHA256: strings.Repeat("0", 64)})})))
		if size == 2 || size == 1 {
			must(t, c.send(Frame{BlobChannel, []byte("xx")}))
		}
		if p := next(t, c); p.Error == nil {
			t.Fatal("invalid upload", size)
		}
	}
	if entries, _ := os.ReadDir(s.DB.BlobDir); len(entries) > 0 {
		t.Fatal("invalid upload left a file")
	}
}
