package core

import "time"

// EventKind is the type of a normalized harness event.
type EventKind string

const (
	// EvReady: the session accepts Submit. Sent once after Open succeeds,
	// and again after anything that blocked input (a trust dialog) clears.
	EvReady EventKind = "ready"

	// EvSettings: another native client changed this thread's settings.
	EvSettings EventKind = "settings"

	// EvState: the harness reported a state change (State).
	EvState EventKind = "state"

	// EvBackground asks the scheduler to recheck Busy. Transient.
	EvBackground EventKind = "background"

	// EvUnloaded records an idle unload without changing user activity.
	EvUnloaded EventKind = "unloaded"

	// EvTurnStarted: a turn began. Origin says who caused it; OriginSelf
	// means the harness started it on its own (a Codex goal, a Claude
	// background-task wake).
	EvTurnStarted EventKind = "turn.started"

	// EvInput: input reached the model's context. Markers lists the Lumi
	// message ids it carried. Input the user typed straight into a native
	// terminal arrives here too, with OriginUser and no markers.
	EvInput EventKind = "input"

	// EvTextDelta: streamed assistant text. Transient: never persisted.
	// Offset is the byte offset of Text within the message ItemID.
	EvTextDelta EventKind = "text.delta"

	// EvMessage: a completed assistant message (ItemID, Text).
	EvMessage EventKind = "message"

	// EvToolStarted / EvToolCompleted: a tool call (ItemID, Tool).
	EvToolStarted   EventKind = "tool.started"
	EvToolCompleted EventKind = "tool.completed"

	// EvRequest: the harness needs a person (Request). The turn is paused
	// until Resolve is called or the request is resolved natively.
	EvRequest EventKind = "request"

	// EvRequestResolved: a request ended (Request.ID), by Resolve, natively
	// in the terminal, or because the harness withdrew it.
	EvRequestResolved EventKind = "request.resolved"

	// EvTurnCompleted: the turn ended (Outcome). Text is the last assistant
	// message of the turn, used as the automatic reply to a request.
	EvTurnCompleted EventKind = "turn.completed"

	// EvUsage: context and quota figures (Usage).
	EvUsage EventKind = "usage"

	// EvCompacted: the harness compacted the conversation. Text holds the
	// summary if the harness provides one.
	EvCompacted EventKind = "compacted"

	// EvNotice: something worth showing that changes no state (Text).
	EvNotice EventKind = "notice"

	// EvExited: the harness process or session ended. Error is set on
	// unexpected exits. This is the last event before the channel closes.
	EvExited EventKind = "exited"
)

// Event is one normalized harness event. Fields not used by a kind are empty.
// Text deltas and background notices are transient. The bus adds Parts to
// user input before storage. The protocol truncates oversized events on the wire.
type Event struct {
	// Instance-wide updates (account quota, for example) are not
	// evidence of work in every session sharing an app-server.
	InstanceWide bool      `json:"-"`
	Kind         EventKind `json:"kind"`
	At           time.Time `json:"at"`
	TurnID       string    `json:"turn,omitempty"`
	ItemID       string    `json:"item,omitempty"`

	State   State       `json:"state,omitempty"`
	Origin  Origin      `json:"origin,omitempty"`
	Text    string      `json:"text,omitempty"`
	Offset  int         `json:"offset,omitempty"`
	Markers []MessageID `json:"markers,omitempty"`
	Tool    *ToolCall   `json:"tool,omitempty"`
	Request *Request    `json:"request,omitempty"`
	// Resolution is present on EvRequestResolved only for known decisions.
	Resolution *Resolution `json:"resolution,omitempty"`
	Outcome    Outcome     `json:"outcome,omitempty"`
	Usage      *Usage      `json:"usage,omitempty"`
	Error      string      `json:"error,omitempty"`
	// Settings: on EvReady, EvSettings and EvTurnStarted, the settings in effect, with
	// fields Lumi left empty filled in from the harness where known.
	Settings *Settings `json:"settings,omitempty"`
	// Parts preserves a person's original chips on EvInput for history and replay.
	Parts []Part `json:"parts,omitempty"`
	// Delivered preserves each non-user message in an EvInput batch, without
	// the source labels and framing sent to the model.
	Delivered []Delivered `json:"delivered,omitempty"`
}

type Delivered struct {
	ID      MessageID `json:"id"`
	From    ThreadID  `json:"from"`
	Kind    string    `json:"kind"`
	ReplyTo MessageID `json:"replyTo,omitempty"`
	Text    string    `json:"text"`
}

// State is what the harness itself reports about its session.
type State string

const (
	StateIdle State = "idle"
	StateBusy State = "busy"
	// StateBlocked: the native UI waits for something only a person at the
	// terminal can do (login, a dialog Lumi does not understand).
	StateBlocked State = "blocked"
)

// Origin says who a piece of input, or a turn, came from.
type Origin string

const (
	OriginUser  Origin = "user"  // a person, through Lumi or the native terminal
	OriginAgent Origin = "agent" // another thread; the text carries Lumi's source label
	OriginLumi  Origin = "lumi"  // Lumi itself: restart notes, deadlock nudges
	OriginSelf  Origin = "self"  // the harness started a turn on its own
)

// Outcome is how a turn ended.
type Outcome string

const (
	OutcomeDone        Outcome = "done"
	OutcomeInterrupted Outcome = "interrupted" // a person interrupted it
	OutcomeFailed      Outcome = "failed"      // API or harness error (Error)
)

// ToolCall describes one tool call. Title is a one-line summary a person can
// read ("Bash: go test ./..."). Output keeps only the tail.
type ToolCall struct {
	Name   string `json:"name"`
	Title  string `json:"title"`
	Status string `json:"status,omitempty"` // "ok" | "error" | "denied"
	Output string `json:"output,omitempty"`
}

// RequestKind is what a person is asked for.
type RequestKind string

const (
	RequestPermission RequestKind = "permission" // allow or deny a tool call
	RequestQuestion   RequestKind = "question"   // the model asked the user (AskUserQuestion, request_user_input)
	RequestTrust      RequestKind = "trust"      // the harness asks whether to trust a folder
)

// Request is something only a person can decide. ID is unique within the
// session and stable across reconnects.
type Request struct {
	ID        string      `json:"id"`
	Kind      RequestKind `json:"kind"`
	Title     string      `json:"title"`
	Detail    string      `json:"detail,omitempty"`
	Tool      string      `json:"tool,omitempty"`
	Questions []Question  `json:"questions,omitempty"`
}

type Question struct {
	ID      string   `json:"id,omitempty"`
	Header  string   `json:"header,omitempty"`
	Text    string   `json:"text"`
	Options []Option `json:"options,omitempty"`
	Multi   bool     `json:"multi,omitempty"`
}

type Option struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// Resolution answers a Request. For permission and trust, Allow decides and
// Message gives a reason only where the harness supports it. For questions,
// Answers maps Question.ID to the chosen label or free text.
type Resolution struct {
	Allow   bool              `json:"allow"`
	Message string            `json:"message,omitempty"`
	Answers map[string]string `json:"answers,omitempty"`
}

// Usage is what the harness reports about context and quota. Zero values
// mean "not reported".
type Usage struct {
	ContextTokens  int64       `json:"contextTokens,omitempty"`
	ContextWindow  int64       `json:"contextWindow,omitempty"`
	CacheExpiresAt *time.Time  `json:"cacheExpiresAt,omitempty"`
	Limits         []RateLimit `json:"limits,omitempty"`
}

type RateLimit struct {
	Name     string     `json:"name"` // "5h", "7d", ...
	UsedPct  float64    `json:"usedPct"`
	ResetsAt *time.Time `json:"resetsAt,omitempty"`
}
