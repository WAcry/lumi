package core

import (
	"context"
	"errors"
	"net/http"
)

// Adapter drives one harness. It knows nothing about threads, messages or
// other harnesses: the bus decides what to deliver and when; the adapter only
// turns harness specifics into Sessions and Events.
type Adapter interface {
	Harness() Harness
	// Open starts a new native session, or resumes spec.NativeID. It returns
	// once the process is running; readiness is reported with EvReady.
	Open(ctx context.Context, spec SessionSpec) (Session, error)
}

// SessionSpec is everything an adapter needs to run one thread's session.
type SessionSpec struct {
	Thread   ThreadID
	Instance Instance
	Cwd      string
	Settings Settings
	NativeID string // "" = new session; otherwise resume it

	// Env is the full child environment, already built by lumid: the
	// inherited environment minus session-scoped variables of whatever
	// launched lumid, plus Instance.Env.
	Env []string

	// MCPURL is this thread's Lumi MCP endpoint (streamable HTTP). The URL
	// carries a per-thread secret and tells lumid who is calling.
	MCPURL string

	// Instructions is Lumi's standing guidance. Claude Code receives it via
	// --append-system-prompt and Codex via additionalContext on turn/start.
	Instructions string

	// Loopback serves the adapter's own callbacks (hooks, Claude mod).
	Loopback Loopback

	// StateDir is a private directory for this thread's generated files.
	StateDir string
}

// Session is one live harness session.
//
// Rules every adapter follows:
//   - Events is drained by the bus without delay; adapters may block on send.
//   - EvExited is sent exactly once, last, and then the channel is closed.
//   - Every Submit is followed by EvInput carrying its Markers once the
//     harness confirms the text reached the context, or by an error.
//   - Submit while a turn runs returns ErrBusy unless Input.Steer is set.
//   - Submit may block until the harness confirms the input (for a steer,
//     until the next tool boundary). Never call it from the goroutine that
//     drains Events.
type Session interface {
	// NativeID is the harness's own session id (Claude session UUID, Codex
	// thread id). Known at Open, it may change on a later EvReady.
	NativeID() string

	Events() <-chan Event

	// Submit sends input. When idle it starts a turn. With Steer it enters
	// the running turn at the next tool boundary, interrupting nothing.
	Submit(ctx context.Context, in Input) error

	// Interrupt stops the running turn, as a person pressing Esc would.
	Interrupt(ctx context.Context) error

	// Resolve answers a Request previously sent with EvRequest. Include the
	// accepted answer in EvRequestResolved. A withdrawal or native action
	// with no reported decision leaves Resolution nil.
	Resolve(ctx context.Context, requestID string, r Resolution) error

	// Contains reports whether the native transcript already holds text
	// carrying marker. lumid uses it after a restart to avoid delivering a
	// message twice.
	Contains(ctx context.Context, marker MessageID) (bool, error)

	// Close ends the session's process. The native session stays resumable.
	Close(ctx context.Context) error

	// Terminal is the native terminal, or nil if the harness has none.
	Terminal() Terminal
}

// BackgroundWork is optional. Busy must be a nonblocking snapshot: the
// scheduler may read it while the adapter is waiting to send an event.
// Changes should accompany a session event (EvBackground if needed).
type BackgroundWork interface {
	Busy() bool
}

// Input is what one delivery hands the harness.
type Input struct {
	// Text is what the model reads. For a person's message from the UI it is
	// the plain-text rendering of Parts.
	Text string
	// Parts is set only for one person's message sent from the UI. Adapters
	// deliver its references natively where the harness supports them.
	Parts []Part
	// Origin decides how the harness is told who is speaking: OriginUser is
	// the person's own words; anything else is presented as not coming from
	// the user.
	Origin  Origin
	Steer   bool
	Markers []MessageID
	// Settings are the thread's current settings. Before starting a turn,
	// an adapter applies any change since the last one. A steer leaves them
	// for the next turn.
	Settings Settings
}

// ErrBusy is returned by Submit when a turn is running and Steer is false.
var ErrBusy = errors.New("session is busy")

// ErrRejected means the input was definitely not accepted. The session
// remains usable and the bus should not retry this input.
var ErrRejected = errors.New("input rejected")

// Terminal is a harness's native terminal, mirrored by lumid so any number
// of clients can watch it and a reconnecting client gets a full repaint.
type Terminal interface {
	// Attach returns bytes that repaint the current screen and the live
	// output that follows them, with no gap or overlap. A nil chunk means
	// overflow: attach again before canceling the old subscription. A
	// closed channel ends this viewer. Always cancel a successful attach.
	Attach() (repaint []byte, out <-chan []byte, cancel func(), err error)
	Write(p []byte) (int, error)
	Resize(cols, rows int) error
	// Text is the current screen as plain text, for detection and tests.
	Text() string
}

// Loopback is lumid's HTTP server on 127.0.0.1.
type Loopback interface {
	// Mount serves h under a fresh path holding 128 random bits and returns
	// its absolute URL ("http://127.0.0.1:<port>/<secret>/"). Other local
	// users can reach the port, so the secret is the only protection.
	Mount(h http.Handler) (url string, unmount func())
}
