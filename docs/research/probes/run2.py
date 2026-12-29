import sys, json, threading, time, uuid, os, re, queue
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from winpty import PtyProcess
import pyte
which, ws, outdir = sys.argv[1], sys.argv[2], sys.argv[3]
modq = queue.Queue(); secret = {}; T0 = time.time(); ev = []; cond = threading.Condition(); chanq = queue.Queue(); rewq = queue.Queue()
def log(kind, **k):
    with cond: ev.append((round(time.time()-T0,2), kind, k)); cond.notify_all()
class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self,*a): pass
    def send(self, body=b"", code=200):
        self.send_response(code); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        q = modq if self.path=="/modpoll" else chanq if self.path=="/chanpoll" else rewq if self.path=="/rewake" else None
        if q is None: return self.send(b"",405)
        (self.path!="/modpoll") and log("GET "+self.path)
        try: self.send(q.get(timeout=20 if self.path in("/chanpoll","/modpoll") else 90).encode())
        except queue.Empty: self.send(b"")
    def do_POST(self):
        d = json.loads(self.rfile.read(int(self.headers["Content-Length"])) or b"{}")
        if self.path == "/hook":
            n = d.get("hook_event_name"); log("hook:"+str(n), **d); r = {}
            if n == "PreToolUse" and d.get("tool_name") == "AskUserQuestion":
                time.sleep(2); ti = d["tool_input"]; ti["answers"] = {q["question"]: q["options"][-1]["label"] for q in ti["questions"]}
                r = {"hookSpecificOutput":{"hookEventName":n,"permissionDecision":"allow","updatedInput":ti}}
            if n == "PermissionRequest":
                c = d.get("tool_input",{}).get("command",""); ok = d.get("tool_name","").startswith("mcp__mimimo") or c.strip()=="mkdir okdir" or bool(re.fullmatch(r"\s*(sleep \d+|echo [\w ]+)(\s*&&\s*echo [\w ]+)?\s*", c))
                r = {"hookSpecificOutput":{"hookEventName":n,"decision":({"behavior":"allow"} if ok else {"behavior":"deny","message":"User declined in Mimimo UI: use another name."})}}
            return self.send(json.dumps(r).encode())
        if self.path == "/mod": log("mod:"+d["kind"], d=d["data"]); return self.send(b"{}")
        if self.path == "/status": log("status", ctx=d.get("context_window"), cache=d.get("prompt_cache"), limits=d.get("rate_limits")); return self.send(b"")
        if self.path == "/sock": secret.update(d); log("sock", have=bool(d.get("s")) and bool(d.get("t"))); return self.send(b"{}")
        if self.path == "/mcp":
            m = d.get("method"); 
            if "id" not in d: return self.send(b"",202)
            if m == "initialize": res = {"protocolVersion":d["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"mimimo","version":"0"}}
            elif m == "tools/list": res = {"tools":[{"name":"thread_send","description":"Send a message to another agent thread.","inputSchema":{"type":"object","properties":{"to":{"type":"string"},"message":{"type":"string"}},"required":["to","message"]}}]}
            elif m == "tools/call": log("mcp:call", **d["params"]); res = {"content":[{"type":"text","text":"{\"delivered\":true,\"id\":\"m1\"}"}]}
            else: res = {}
            return self.send(json.dumps({"jsonrpc":"2.0","id":d["id"],"result":res}).encode())
        self.send(b"",404)
srv = ThreadingHTTPServer(("127.0.0.1",0),H); srv.daemon_threads=True; threading.Thread(target=srv.serve_forever,daemon=True).start()
base = f"http://127.0.0.1:{srv.server_port}"
here = os.path.dirname(os.path.abspath(__file__)); py = sys.executable; sid = str(uuid.uuid4())
http = [{"hooks":[{"type":"http","url":base+"/hook","timeout":10}]}]
hooks = {e:http for e in ["UserPromptSubmit","MessageDisplay","PreToolUse","PostToolUse","PermissionRequest","Stop","StopFailure","Notification","PreCompact","PostCompact","SessionEnd"]}
hooks["SessionStart"] = [{"hooks":[{"type":"command","command":"curl","args":["-s","-X","POST","-H","Content-Type: application/json","--data-binary","@-",base+"/hook"]}]}]
def mf(o):
    f = os.path.join(outdir, f"mcp{which}.json"); json.dump(o, open(f,"w")); return f
argv = [r"C:\Users\david\.local\bin\claude.exe","--session-id",sid,"--model","haiku","--setting-sources","project","--strict-mcp-config","--disallowedTools","Agent,Workflow"]
hooks["Interrupt"] = http
st_cmd = f"curl -s -X POST -H Content-Type:application/json --data-binary @- {base}/status"
extra = {}
if which == "C": argv += ["--permission-mode","manual"]; extra["statusLine"] = {"type":"command","command":st_cmd}
if which == "D":
    argv += ["--plugin-dir", os.path.join(here,"mod")]
    hooks["SessionStart"].append({"hooks":[{"type":"command","command":py,"args":[os.path.join(here,"sock.py"),base]}]})
sf = os.path.join(outdir, f"settings{which}.json"); json.dump({"hooks":hooks, **extra}, open(sf,"w")); argv += ["--settings", sf]
env = {k:v for k,v in os.environ.items() if not k.upper().startswith("CLAUDE")}; env["MIMIMO_BASE"]=base
p = PtyProcess.spawn(argv, cwd=ws, env=env, dimensions=(40,120)); log("spawn", pid=p.pid)
scr = pyte.Screen(120,40); st = pyte.Stream(scr); raw = [0]
def rd():
    while True:
        try: s = p.read(65536)
        except Exception: log("pty:eof"); return
        raw[0] += len(s)
        try: st.feed(s)
        except Exception: pass
threading.Thread(target=rd,daemon=True).start()
def text(): return "\n".join(l.rstrip() for l in list(scr.display) if l.strip())
def wait(pred, to, since=0):
    end = time.time()+to
    with cond:
        while True:
            for i in range(since,len(ev)):
                if pred(ev[i]): return i
            left = end-time.time()
            if any(e[1]=="pty:eof" for e in ev[-3:]): return -1
            if left <= 0: return -1
            cond.wait(left)
def hook(n): return lambda e: e[1]=="hook:"+n
def submit(t):
    n = len(ev); p.write("\x1b[200~"+t+"\x1b[201~"); time.sleep(0.25); p.write("\r"); log("submit", text=t); return n
shots = {}
try:
    end = time.time()+22; ready = False
    def cur():
        return next((l for l in text().split("\n") if re.match(r"\s*[\u276f\u203a>]\s", l)), "")
    while time.time() < end and p.isalive():
        t = text(); low = t.lower()
        if "enter to confirm" in low:
            shots.setdefault("dialog%d" % (1 if "trust this folder" in low else 2), t); c = cur()
            good = ("Yes" in c) if "trust this folder" in low else ("exit" not in c.lower() and c != "")
            p.write("\r" if good else "\x1b[B"); log("dialog-key", cursor=c, key="enter" if good else "down"); time.sleep(0.5); continue
        if any(hook("SessionStart")(e) for e in ev): ready = True; break
        time.sleep(0.1)
    if not ready: shots["notready"]=text(); raise SystemExit("not ready: "+ascii(text()[-1200:]))
    time.sleep(0.8); shots["ready"]=text(); log("ready")
    if not p.isalive(): raise SystemExit('exited early: '+text()[-1500:])
    if which == "C":
        n = submit("Run exactly these two Bash commands as separate calls, in order: `mkdir okdir` then `mkdir nodir`. If one is declined do not retry; just say what happened in one line."); wait(hook("Stop"),25,n)
        n = submit("Use the AskUserQuestion tool to ask me one question: which color, with options Red and Blue. Then reply with only the chosen color."); wait(hook("Stop"),20,n); time.sleep(0.5)
        n = submit("Write a 60 line numbered list of animals. No tools."); wait(hook("MessageDisplay"),12,n); time.sleep(0.8); p.write("\x1b"); log("esc"); wait(hook("Interrupt"),5,n); time.sleep(1); shots["after_esc"]=text()
        import subprocess
        fid = str(uuid.uuid4()); t=time.time()
        r = subprocess.run([argv[0],"-p","--model","haiku","--resume",sid,"--fork-session","--session-id",fid,"--setting-sources","project","--strict-mcp-config","--output-format","json","In one word: which color did I choose earlier?"],cwd=ws,env=env,capture_output=True,text=True,encoding="utf-8",timeout=25)
        try: j=json.loads(r.stdout); log("fork", secs=round(time.time()-t,1), same_requested_id=(j.get("session_id")==fid), result=j.get("result"), cache=j.get("usage",{}).get("cache_read_input_tokens"))
        except Exception: log("fork", err=r.stderr[-300:], out=r.stdout[-300:])
        n = submit("Reply with exactly: PARENT_OK"); wait(hook("Stop"),15,n)
    if which == "D":
        def cmd(op, **k): i=len(ev); log("cmd", op=op, **k); modq.put(json.dumps({"id":op,"op":op,"args":k})); return i
        def peer(t):
            from multiprocessing.connection import Client
            log("peer", text=t)
            with open(secret["s"], "r+b", buffering=0) as f:
                f.write((json.dumps({"type":"auth","token":secret["t"]})+"\n"+json.dumps({"type":"user","message":{"role":"user","content":t}})+"\n").encode()); time.sleep(0.4)
        done = lambda e: e[1]=="mod:turn.complete"
        n = cmd("submit", text="Reply with a 5 line list of fruits. No tools."); wait(done,18,n); time.sleep(0.4)
        n = submit("Run the Bash command `sleep 5` in the foreground, then reply with one short line."); wait(hook("PreToolUse"),12,n); time.sleep(1)
        cmd("submit", text="Add the word MANGO to your reply.", wait=False)
        try: peer("Add the word KIWI to your reply.")
        except Exception as x: log("peer-error", x=repr(x))
        wait(done,20,n); time.sleep(2)
        try: n=len(ev); peer("Another agent asks: reply with exactly PEER_OK"); wait(done,12,n)
        except Exception as x: log("peer-error", x=repr(x))
        cmd("usage"); n = cmd("compact"); wait(hook("PostCompact"),15,n); n=cmd("messages"); wait(lambda e:e[1] in("mod:result","mod:error") and e[2]["d"].get("id")=="messages",4,n); shots["end"]=text()
finally:
    n=len(ev)
    if p.isalive(): submit("/exit"); wait(hook("SessionEnd"),6,n) 
    if p.isalive(): p.terminate(force=True)
    json.dump({"sid":sid,"events":ev,"shots":shots,"raw_bytes":raw[0]}, open(os.path.join(outdir,f"res{which}.json"),"w",encoding="utf-8"), ensure_ascii=False, indent=1)
    print(which,"done",round(time.time()-T0,1),"s events",len(ev))
