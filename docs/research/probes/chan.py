# stdio MCP server that is also a channel: polls the daemon for messages to push
import sys, json, threading, time, urllib.request
base = sys.argv[1]; lock = threading.Lock()
def out(o):
    with lock:
        sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
def poll():
    while True:
        try:
            r = urllib.request.urlopen(base + "/chanpoll", timeout=30).read().decode()
            if r: out({"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":r,"meta":{"from":"codex-reviewer","msg_id":"m1"}}})
        except Exception: time.sleep(0.3)
for line in sys.stdin:
    try: m = json.loads(line)
    except Exception: continue
    if m.get("method") == "initialize":
        out({"jsonrpc":"2.0","id":m["id"],"result":{"protocolVersion":m["params"]["protocolVersion"],"capabilities":{"tools":{},"experimental":{"claude/channel":{}}},"serverInfo":{"name":"mimimo","version":"0"},"instructions":"Messages from other agents arrive as channel events."}})
        threading.Thread(target=poll, daemon=True).start()
    elif m.get("method") == "tools/list": out({"jsonrpc":"2.0","id":m["id"],"result":{"tools":[]}})
    elif "id" in m: out({"jsonrpc":"2.0","id":m["id"],"result":{}})
