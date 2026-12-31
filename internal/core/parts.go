package core

import "context"

// Part is one piece of a person's message from the UI: text, or a reference
// shown as a chip. A reference carries everything needed to deliver it again
// after a restart. lumid validates references when the message is sent.
//
// At most one skill may appear, and only as the first part that is
// not blank text.
type Part struct {
	Kind PartKind `json:"kind"`
	// Text: PartText.
	Text string `json:"text,omitempty"`
	// ID: the thread id of PartThread or the uploaded blob id of PartImage.
	ID string `json:"id,omitempty"`
	// Path: PartFile or PartDirectory (absolute, on the thread's machine),
	// PartSkill (as the harness listed it) and PartImage (the uploaded file).
	Path string `json:"path,omitempty"`
	// Name: PartSkill, PartTool, and the original file name of
	// PartImage.
	Name string `json:"name,omitempty"`
	// Server: the MCP server of PartTool.
	Server string `json:"server,omitempty"`
}

type PartKind string

const (
	PartText      PartKind = "text"
	PartThread    PartKind = "thread"
	PartFile      PartKind = "file"
	PartDirectory PartKind = "directory"
	PartSkill     PartKind = "skill"
	PartTool      PartKind = "tool"

	PartImage PartKind = "image"
)

// Settings are a thread's choices that a person can change between turns. An
// empty field keeps the user's own harness configuration.
type Settings struct {
	Model      string     `json:"model,omitempty"`
	Effort     string     `json:"effort,omitempty"`
	Permission Permission `json:"permission,omitempty"`
}

// Permission is a preset for what the harness may do without asking. Each
// adapter maps the presets to its own modes and lists the ones it supports.
type Permission string

const (
	PermissionAsk   Permission = "ask"   // manual approval in Claude, read-only access in Codex
	PermissionEdits Permission = "edits" // accept edits in Claude, workspace write access in Codex
	PermissionAuto  Permission = "auto"  // the harness's automatic reviewer decides
	PermissionFull  Permission = "full"  // never ask
)

// Capability is something a person can pick in the composer or its settings
// row.
type Capability struct {
	Kind CapabilityKind `json:"kind"`
	Name string         `json:"name"`
	// A model may have a shorthand name as well as a concrete API id.
	Resolved    string `json:"resolved,omitempty"`
	DisplayName string `json:"displayName,omitempty"`
	// Server: the MCP server of a tool.
	Server string `json:"server,omitempty"`
	// Path: where a skill lives, to send back in Part.Path.
	Path        string `json:"path,omitempty"`
	Description string `json:"description,omitempty"`
	// Scope: builtin, user, project or plugin.
	Scope string `json:"scope,omitempty"`
	// Efforts: the reasoning efforts a model accepts.
	Efforts []string `json:"efforts,omitempty"`
	// DefaultEffort is the configured or native default for this model.
	DefaultEffort string `json:"defaultEffort,omitempty"`
	// Default: the model, effort or permission in effect when Lumi sets none.
	Default bool `json:"default,omitempty"`
}

type CapabilityKind string

const (
	CapModel      CapabilityKind = "model"
	CapPermission CapabilityKind = "permission"
	CapSkill      CapabilityKind = "skill"

	CapServer CapabilityKind = "server"
	CapTool   CapabilityKind = "tool"
)

// Lister is implemented by adapters that can list capabilities. Without a
// session it lists what is known before a thread starts. With a live session
// it may add what only a running harness knows, such as MCP tools.
type Lister interface {
	List(ctx context.Context, q ListQuery) (Listing, error)
}

// ListFunc looks up capabilities for a resolved instance on this machine.
type ListFunc func(context.Context, ListQuery) (Listing, error)

type ListQuery struct {
	Instance Instance
	Cwd      string
	Env      []string
	// PreviewDir selects a new instance configuration during setup.
	PreviewDir *string
	// Session is the thread's live session, or nil.
	Session Session
	Kinds   []CapabilityKind
	// Server limits tools to one MCP server.
	Server string
}

type Listing struct {
	Items []Capability `json:"items"`
	// Partial: some data is unavailable (no live session, MCP still
	// starting, or part of the query failed).
	Partial bool `json:"partial,omitempty"`
}
