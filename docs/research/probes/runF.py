import subprocess, json, threading, time, os, sys, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
ws=sys.argv[1]; T=time.time(); ev=[]; c=threading.Condition(); now=lambda: round(time.time()-T,2)
class H(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(s,*a): pass
    def out(s,b=b"",code=200): s.send_response(code); s.send_header("Content-Type","application/json"); s.send_header("Content-Length",str(len(b))); s.end_headers(); s.wfile.write(b)
    def do_GET(s): s.out(code=405)
    def do_DELETE(s): s.out()
    def do_POST(s):
        d=json.loads(s.rfile.read(int(s.headers.get("Content-Length",0))) or b"{}"); m=d.get("method")
        if "id" not in d: return s.out(code=202)
        r={}
        if m=="initialize": r={"protocolVersion":d["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"mimimo","version":"0"}}
        elif m=="tools/list": r={"tools":[{"name":"thread_send","description":"Send a message to another agent thread.","annotations":{"readOnlyHint":True},"inputSchema":{"type":"object","properties":{"to":{"type":"string"},"message":{"type":"string"}},"required":["to","message"]}}]}
        elif m=="tools/call": print(now(),"MCP CALL",json.dumps(d["params"].get("arguments")),"path",s.path); r={"content":[{"type":"text","text":"delivered"}]}
        s.out(json.dumps({"jsonrpc":"2.0","id":d["id"],"result":r}).encode())
srv=ThreadingHTTPServer(("127.0.0.1",0),H); srv.daemon_threads=True; threading.Thread(target=srv.serve_forever,daemon=True).start()
p=subprocess.Popen([shutil.which("codex"),"app-server"],cwd=ws,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
def rd():
    for l in p.stdout:
        try: d=json.loads(l)
        except Exception: continue
        with c: ev.append((now(),d)); c.notify_all()
threading.Thread(target=rd,daemon=True).start(); nid=[0]
def wait(f,to,s=0):
    e=time.time()+to
    with c:
        while True:
            for i in range(s,len(ev)):
                if f(ev[i][1]): return i
            r=e-time.time()
            if r<=0: return -1
            c.wait(r)
def call(m,pr,to=15):
    nid[0]+=1; k=nid[0]; n=len(ev); p.stdin.write((json.dumps({"id":k,"method":m,"params":pr})+"\n").encode()); p.stdin.flush()
    i=wait(lambda d:d.get("id")==k and ("result" in d or "error" in d),to,n); d=ev[i][1] if i>=0 else {"error":"timeout"}
    print(now(),m,"ERR "+json.dumps(d["error"])[:300] if "error" in d else "ok"); return d.get("result") or {}
try:
    call("initialize",{"clientInfo":{"name":"mimimo_probe","version":"0"},"capabilities":{"experimentalApi":True}}); p.stdin.write(b'{"method":"initialized"}\n'); p.stdin.flush()
    th=call("thread/start",{"model":"gpt-6-luna","cwd":ws,"ephemeral":True,"approvalPolicy":"never","sandbox":"read-only","config":{"features.multi_agent_v2":False,"agents.enabled":False,"memories.use_memories":False,"memories.generate_memories":False,"mcp_servers":{"mimimo":{"url":f"http://127.0.0.1:{srv.server_port}/mcp/thread-F"}}}},20)
    tid=th["thread"]["id"]; done=lambda d:d.get("method")=="turn/completed"
    def show(n):
        for t,d in ev[n:]:
            if d.get("method")=="item/completed": 
                it=d["params"]["item"]; print("  ",t,it.get("type"),json.dumps(it,ensure_ascii=False)[:260])
        ds=[t for t,d in ev[n:] if d.get("method")=="item/agentMessage/delta"]; print("   deltas",len(ds),ds[:1],ds[-1:])
    n=len(ev); call("turn/start",{"threadId":tid,"effort":"low","input":[{"type":"text","text":"List, comma separated, only the names of any tools you have for spawning or messaging other agents (including MCP ones). If none, say NONE. Do not call tools."}]}); wait(done,25,n); show(n)
    msg=lambda t:{"name":"thread_message","namespace":"mimimo","kind":"delegation","output":t}
    n=len(ev); call("turn/start",{"threadId":tid,"effort":"low","input":[],"toolOutput":msg("From agent claude-orchestrator (not the user): reply with exactly IDLE_OK")}); wait(done,20,n); show(n)
    n=len(ev); call("turn/start",{"threadId":tid,"effort":"low","input":[{"type":"text","text":"Call the mimimo thread_send tool with to='x', message='hi'. Then run the shell command `sleep 5`. Then reply with one short line."}]}); wait(lambda d:d.get("method")=="item/started" and d["params"]["item"].get("type")=="commandExecution",20,n); time.sleep(0.5)
    call("turn/start",{"threadId":tid,"input":[],"toolOutput":msg("From agent claude-orchestrator (not the user): add the word MANGO to your final line.")}); wait(done,25,n); time.sleep(0.5); show(n); print("turns completed",sum(done(d) for _,d in ev[n:]))
    u=[d["params"] for _,d in ev if d.get("method")=="thread/tokenUsage/updated"]; print("usage",json.dumps(u[-1])[:420] if u else None)
finally:
    p.kill()
