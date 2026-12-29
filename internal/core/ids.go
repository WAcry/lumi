// Package core holds the contracts every lumid subsystem shares: identifiers,
// harness instances, the normalized event model and the adapter interface.
// It has no behaviour of its own and imports nothing from the rest of lumid.
package core

import (
	"crypto/rand"
	"regexp"

	"github.com/oklog/ulid/v2"
)

// ThreadID is "thr_" followed by a ULID. ULIDs are unique across machines, so
// the id stays valid when threads on several machines are shown together; the
// machine a thread lives on is stored next to it, not encoded in the id.
type ThreadID string

// MessageID is "msg_" followed by a ULID. It is also the marker Lumi embeds in
// delivered text, so a restarted lumid can tell whether a harness already
// received a message.
type MessageID string

// MachineID identifies one lumid installation (one user on one machine).
type MachineID string

func NewThreadID() ThreadID   { return ThreadID("thr_" + newULID()) }
func NewMessageID() MessageID { return MessageID("msg_" + newULID()) }
func NewMachineID() MachineID { return MachineID("mch_" + newULID()) }

// ThreadRef finds thread references in free text, for "a reference is a grant".
var ThreadRef = regexp.MustCompile(`\bthr_[0-9A-HJKMNP-TV-Z]{26}\b`)

// MessageRef finds message markers in free text and transcripts.
var MessageRef = regexp.MustCompile(`\bmsg_[0-9A-HJKMNP-TV-Z]{26}\b`)

func newULID() string { return ulid.MustNew(ulid.Now(), rand.Reader).String() }
