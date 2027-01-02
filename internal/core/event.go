package core

import "time"

// EventKind is the type of a normalized harness event.
type EventKind string

const (
	// EvReady: the session accepts Submit. Sent once after Open succeeds,
	// and again when the native session ID changes.
	EvReady EventKind = "ready"

	// EvSettings: the harness changed this thread's settings.
	EvSettings EventKind = "settings"

	// EvState: the harness reported a state change (State).
	EvState EventKind = "state"

	// EvAgentInfo records the identity of a native agent without advancing its turn.
	EvAgentInfo EventKind = "agent.info"

	// EvBackground asks the scheduler to recheck Busy. Transient.
	EvBackground EventKind = "background"

	// EvUnloaded records an idle unload without changing user activity.
	EvUnloaded EventKind = "unloaded"

	// EvTurnStarted: a turn began. Origin says who caused it; OriginSelf
	// means the harness started it on its own (a Codex goal, a Claude
	// background-task wake).
	EvTurnStarted EventKind = "turn.started"

	// EvInput: input reached the model's context. Markers lists the Lumi
	// message ids it carried.
	EvInput EventKind = "input"

	// EvSent: a message sent explicitly by this thread to To.
	EvSent EventKind = "sent"

	// EvTextDelta: streamed assistant text. Transient: never persisted.
	// Offset is the byte offset of Text within the message ItemID.
	EvTextDelta EventKind = "text.delta"

	// Only the provider's public thinking summary belongs in the timeline.
	// Deltas are ephemeral, the completed summary survives a reload.
	EvReasoningDelta EventKind = "reasoning.delta"
	EvReasoning      EventKind = "reasoning"

	// EvMessage: a completed assistant message (ItemID, Text).
	EvMessage EventKind = "message"

	// EvToolStarted / EvToolCompleted: a tool call (ItemID, Tool).
	EvToolStarted   EventKind = "tool.started"
	EvToolCompleted EventKind = "tool.completed"

	// EvRequest: the harness asks a question or requests permission.
	// Only synchronous requests pause the turn.
	EvRequest EventKind = "request"

	// EvRequestResolved: a request ended (Request.ID), by Resolve or because the harness withdrew it.
	EvRequestResolved EventKind = "request.resolved"

	// EvTurnCompleted: the turn ended (Outcome). Text is the last assistant
	// message of the turn, when provided by the harness.
	EvTurnCompleted EventKind = "turn.completed"

	// EvUsage: context and quota figures (Usage).
	EvUsage EventKind = "usage"

	EvCompacting EventKind = "compacting" // manual compaction accepted by the harness
	// EvCompacted: the harness compacted the conversation. Text holds the
	// summary if the harness provides one.
	EvCompacted EventKind = "compacted"

	// EvNotice: something worth showing that changes no state (Text).
	EvNotice EventKind = "notice"

	// EvExited: the harness process or session ended. Error is set on
	// unexpected exits. This is the last event before the channel closes.
	EvExited EventKind = "exited"
)

// Agent identifies a native subagent within one harness session. Its
// activity has a readable transcript but no independent input channel.
type Agent struct {
	ID, Name, Model, Effort string
}

// Event is one normalized harness event. Fields not used by a kind are empty.
// Text deltas and background notices are transient. The bus adds Parts to
// user input before storage. The protocol truncates oversized events on the wire.
type Event struct {
	Agent     *Agent `json:"-"` // routes this event to a native transcript
	AgentFrom string `json:"-"` // native sender of an input, resolved by the owner
	// Set on successful turn completions. A provider may change session
	// ids later, so record the session alongside the inclusive boundary.
	ForkPoint   string `json:"forkPoint,omitempty"`
	ForkSession string `json:"forkSession,omitempty"`
	// Instance-wide updates (account quota, for example) are not
	// evidence of work in every session sharing an app-server.
	NativePath   string    `json:"-"` // persisted on the thread, not in its timeline
	InstanceWide bool      `json:"-"`
	Kind         EventKind `json:"kind"`
	At           time.Time `json:"at"`
	TurnID       string    `json:"turn,omitempty"`
	ItemID       string    `json:"item,omitempty"`

	State    State       `json:"state,omitempty"`
	To       ThreadID    `json:"to,omitempty"`
	AnswerTo string      `json:"answerTo,omitempty"`
	SentAt   time.Time   `json:"sentAt,omitzero"` // original user send time, including time spent in the queue
	Steer    bool        `json:"steer,omitempty"` // input added to an already running turn
	Origin   Origin      `json:"origin,omitempty"`
	Text     string      `json:"text,omitempty"`
	Offset   int         `json:"offset,omitempty"`
	Markers  []MessageID `json:"markers,omitempty"`
	Tool     *ToolCall   `json:"tool,omitempty"`
	Request  *Request    `json:"request,omitempty"`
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
	Request string    `json:"request,omitempty"`
	ReplyTo MessageID `json:"replyTo,omitempty"`
	Text    string    `json:"text"`
}

// State is what the harness itself reports about its session.
type State string

const (
	StateIdle State = "idle"
	StateBusy State = "busy"
)

// Origin says who a piece of input, or a turn, came from.
type Origin string

const (
	OriginUser  Origin = "user"  // a person, through Lumi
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

// RequestKind is what a person is asked for.
type RequestKind string

const (
	RequestPermission RequestKind = "permission" // allow or deny a tool call
	RequestQuestion   RequestKind = "question"   // the model asked the user (AskUserQuestion, request_user_input)
)

// Request IDs are unique within the session. Async questions can be
// answered by a later delivery, even after unloading the session.
type Request struct {
	Async      bool       `json:"async,omitempty"`
	Agent      string     `json:"agent,omitempty"`      // native question relayed by the owning session
	Responders []ThreadID `json:"responders,omitempty"` // threads invited by the bus

	At        time.Time   `json:"at,omitzero"` // when the bus heard it
	ID        string      `json:"id"`
	Kind      RequestKind `json:"kind"`
	Title     string      `json:"title"`
	Detail    string      `json:"detail,omitempty"`
	Tool      string      `json:"tool,omitempty"`
	Questions []Question  `json:"questions,omitempty"`
}

type Question struct {
	Secret  bool     `json:"secret,omitempty"`
	ID      string   `json:"id"`
	Header  string   `json:"header,omitempty"`
	Text    string   `json:"text"`
	Options []Option `json:"options,omitempty"`
	Multi   bool     `json:"multi,omitempty"`
}

type Option struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// Resolution answers a Request. For permissions, Allow decides and
// Message gives a reason only where the harness supports it. For questions,
// Answers maps Question.ID to the chosen label or free text.
type Resolution struct {
	By          ThreadID `json:"by,omitempty"` // set by the bus, only for a thread's answer
	Attribution string   `json:"-"`            // human-readable source for native question tools

	Allow   bool              `json:"allow"`
	Message string            `json:"message,omitempty"`
	Answers map[string]string `json:"answers,omitempty"`
}

// Answer preserves a question's native identity across an asynchronous reply.
type Answer struct {
	ID       string `json:"questionItemId"`
	Question string `json:"question"`
	Answer   string `json:"answer"`
}

// Tokens describes the most recent model request, not the sum of the
// calls in a turn. Input includes cache reads and writes. Reasoning is
// part of output. Missing optional counters are different from a known zero.
type Tokens struct {
	Input      int64  `json:"input"`
	Cached     int64  `json:"cached"`
	CacheWrite *int64 `json:"cacheWrite,omitempty"`
	Output     int64  `json:"output"`
	Reasoning  *int64 `json:"reasoning,omitempty"`
}

// Usage reports the context footprint and any known model limits.
type Usage struct {
	Last          *Tokens     `json:"last,omitempty"`
	ContextTokens int64       `json:"contextTokens,omitempty"`
	ContextWindow int64       `json:"contextWindow,omitempty"`
	Limits        []RateLimit `json:"limits,omitempty"`
}

type RateLimit struct {
	Name     string     `json:"name"` // "5h", "7d", ...
	UsedPct  float64    `json:"usedPct"`
	ResetsAt *time.Time `json:"resetsAt,omitempty"`
}
