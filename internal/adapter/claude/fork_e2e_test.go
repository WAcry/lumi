//go:build e2e

package claude

import (
	"testing"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
)

func TestCLIForkPinned(t *testing.T) {
	h := setup(t)
	var probe adaptertest.ForkProbe
	h.observe = probe.Observe
	probe.Check(t, h.adapter, h.spec)
}
