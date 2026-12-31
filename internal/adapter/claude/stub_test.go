//go:build e2e

package claude

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
)

func (h *harness) stub() {
	var seq atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return
		}
		var req struct {
			Model    string
			Stream   bool
			Messages []struct {
				Role    string
				Content json.RawMessage
			}
		}
		if json.Unmarshal(body, &req) != nil || len(req.Messages) == 0 {
			http.Error(w, "bad request", 400)
			return
		}
		if h.observe != nil {
			h.observe(string(body))
		}
		var last string
		for _, m := range req.Messages {
			if m.Role == "assistant" {
				last = ""
			} else {
				last += string(m.Content)
			}
		}
		n := seq.Add(1)
		answer := "OK"
		tool := ""
		var input object
		switch {
		case strings.Contains(last, "Write the title"):
			answer = "Lumi test"
		case strings.Contains(last, "What is the Lumi"):
			for _, word := range []string{"SKYBLUE72", "MARBLE27"} {
				if strings.Contains(string(body), word) {
					answer = word
				}
			}
		case strings.Contains(last, "name of the plugin") && strings.Contains(last, "lumi"):
			answer = "lumi"
		case strings.Contains(last, "RESUMED_OK"):
			answer = "RESUMED_OK"
		case strings.Contains(last, "LUMI_LIST_MODELS"):
			tool = "mcp__lumi__thread_models"
			input = object{}
		case strings.Contains(last, "LUMI_LIST_THREADS"):
			tool = "mcp__lumi__thread_list"
			input = object{}
		case strings.Contains(last, "LUMI_CHILD") && !strings.Contains(last, "tool_result"):
			tool = "Bash"
			input = object{"command": "mkdir childdir"}
		case strings.Contains(last, "LUMI_AGENT") && !strings.Contains(last, "tool_result"):
			tool = "Agent"
			input = object{"description": "Check workspace", "prompt": "LUMI_CHILD", "subagent_type": "general-purpose", "run_in_background": strings.Contains(last, "LUMI_AGENT_BG")}
		case strings.Contains(last, "tool_result") && strings.Contains(string(body), "mkdir childdir"):
			answer = "CHILD_TEXT"
		case strings.Contains(last, "tool_result") && strings.Contains(string(body), "LUMI_AGENT"):
			answer = "PARENT_TEXT"
		case strings.Contains(last, "LUMI_BACKGROUND_TEST"):
			tool = "Bash"
			input = object{"command": "sleep 6", "run_in_background": true}
		case strings.Contains(last, "mkdir okdir"):
			tool = "Bash"
			input = object{"command": "mkdir okdir"}
		case strings.Contains(last, "ZEBRA42"):
			answer = "ZEBRA42"
		case strings.Contains(last, "tool_result") && strings.Contains(string(body), "mkdir nodir") && !strings.Contains(string(body), `"command":"mkdir nodir"`):
			tool = "Bash"
			input = object{"command": "mkdir nodir"}
		case strings.Contains(last, "Use the AskUserQuestion"):
			tool = "AskUserQuestion"
			input = object{"questions": []object{{"header": "Color", "question": "Which color?", "options": []object{{"label": "Red", "description": "Choose red"}, {"label": "Blue", "description": "Choose blue"}}, "multiSelect": false}}}
		case strings.Contains(last, "Blue"):
			answer = "Blue"
		case strings.Contains(last, "sleep 4"):
			tool = "Bash"
			input = object{"command": "sleep 4"}
		case strings.Contains(last, "MANGO"):
			answer = "MANGO"
		}
		msg := object{"id": fmt.Sprint("msg_stub", n), "type": "message", "role": "assistant", "model": req.Model, "content": []object{}, "usage": object{"input_tokens": 100, "output_tokens": 1}}
		if !req.Stream {
			msg["content"] = []object{{"type": "text", "text": "Test"}}
			msg["stop_reason"] = "end_turn"
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(msg)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(event string, v object) {
			v["type"] = event
			data, _ := json.Marshal(v)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
			w.(http.Flusher).Flush()
		}
		send("message_start", object{"message": msg})
		index := 0
		if strings.Contains(last, "LUMI_PUBLIC_SUMMARY") {
			send("content_block_start", object{"index": 0, "content_block": object{"type": "thinking", "thinking": ""}})
			send("content_block_delta", object{"index": 0, "delta": object{"type": "thinking_delta", "thinking": "Checking the result."}})
			send("content_block_delta", object{"index": 0, "delta": object{"type": "signature_delta", "signature": "private-signature"}})
			send("content_block_stop", object{"index": 0})
			index++
		}
		block := object{"type": "text", "text": ""}
		delta := object{"type": "text_delta", "text": answer}
		stop := "end_turn"
		if tool != "" {
			stop = "tool_use"
			block = object{"type": "tool_use", "id": fmt.Sprint("toolu_stub", n), "name": tool, "input": object{}}
			// Reuse an ID across agents to expose accidental cross-talk.
			if tool == "Agent" || input["command"] == "mkdir childdir" {
				block["id"] = "toolu_same"
			}
			data, _ := json.Marshal(input)
			delta = object{"type": "input_json_delta", "partial_json": string(data)}
		}
		send("content_block_start", object{"index": index, "content_block": block})
		send("content_block_delta", object{"index": index, "delta": delta})
		if answer == "CHILD_TEXT" && h.childStream != nil {
			h.childStream(r.Context())
		}
		if strings.Contains(last, "80 numbered") {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(5 * time.Second):
			}
		}
		send("content_block_stop", object{"index": index})
		send("message_delta", object{"delta": object{"stop_reason": stop, "stop_sequence": nil}, "usage": object{"output_tokens": 5}})
		send("message_stop", object{})
	}))
	h.Cleanup(server.Close)
	h.spec.Instance.ConfigDir = h.TempDir()
	h.spec.Env = append(h.spec.Env, "CLAUDE_CONFIG_DIR="+h.spec.Instance.ConfigDir, "ANTHROPIC_BASE_URL="+server.URL, "ANTHROPIC_API_KEY=sk-ant-lumi-stub", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "ANTHROPIC_AUTH_TOKEN=stub", "CLAUDE_CODE_OAUTH_TOKEN=")
	if err := os.WriteFile(filepath.Join(h.spec.Instance.ConfigDir, ".claude.json"), []byte(`{"hasCompletedOnboarding":true,"theme":"dark","customApiKeyResponses":{"approved":["sk-ant-lumi-stub"]}}`), 0600); err != nil {
		h.Fatal(err)
	}
}
