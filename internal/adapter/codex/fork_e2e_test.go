//go:build e2e

package codex

import (
	"fmt"
	"testing"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
)

func TestCLIForkPinned(t *testing.T) {
	var probe adaptertest.ForkProbe
	spec, _, _ := responsesStub(t, func(n int, body string) object {
		probe.Observe(body)
		return object{"type": "message", "id": fmt.Sprintf("answer%d", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "OK"}}}
	})
	probe.Check(t, New(), spec)
}
