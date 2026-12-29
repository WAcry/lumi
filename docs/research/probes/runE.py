import subprocess, json, threading, time, os, sys, uuid
ws=sys.argv[1]; env={k:v for k,v in os.environ.items() if not k.upper().startswith("CLAUDE")}
p=subprocess.Popen([r"C:\Users\david\.local\bin\claude.exe","-p","--model","haiku","--input-format","stream-json","--output-format","stream-json","--include-partial-messages","--verbose","--replay-user-messages","--setting-sources","project","--strict-mcp-config","--allowedTools","Bash(sleep *)"],cwd=ws,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
T=time.time(); ev=[]; c=threading.Condition()
def rd():
    for l in p.stdout:
        try: d=json.loads(l)
        except Exception: continue
        with c: ev.append((round(time.time()-T,2),d)); c.notify_all()
threading.Thread(target=rd,daemon=True).start()
def send(t): p.stdin.write((json.dumps({"type":"user","message":{"role":"user","content":t}})+"\n").encode()); p.stdin.flush(); print(round(time.time()-T,2),"send",t[:60])
def wait(f,to,s):
    e=time.time()+to
    with c:
        while True:
            for i in range(s,len(ev)):
                if f(ev[i][1]): return i
            r=e-time.time()
            if r<=0: return -1
            c.wait(r)
n=0; send("Reply with a 5 line list of fruits. No tools."); i=wait(lambda d:d["type"]=="result",20,n)
ds=[(t,d) for t,d in ev if d["type"]=="stream_event" and d["event"].get("type")=="content_block_delta" and d["event"]["delta"].get("type")=="text_delta"]
print("text deltas",len(ds),"first",ds and ds[0][0],"last",ds and ds[-1][0],"sample",[x[1]["event"]["delta"]["text"] for x in ds[:6]])
n=len(ev); send("Run the Bash command `sleep 5` in the foreground, then reply with one short line."); wait(lambda d:d["type"]=="assistant" and any(b.get("type")=="tool_use" for b in d["message"]["content"]),15,n); time.sleep(1); send("Add the word MANGO to your reply."); i=wait(lambda d:d["type"]=="result",20,n); 
print("result", ev[i][0], ev[i][1].get("result")); init=[d for _,d in ev if d.get("subtype")=="init"][0]; print("init apiKeySource",init.get("apiKeySource"),"tools",len(init.get("tools",[])))
print("types",{d["type"]+":"+str(d.get("subtype") or "") for _,d in ev}); rl=[d for _,d in ev if d["type"]=="rate_limit_event"]; print("rate",json.dumps(rl[-1])[:400] if rl else None)
p.stdin.close(); p.wait(10)
