import json,sys
drop={"session_id","transcript_path","cwd","hook_event_name","permission_mode","prompt_id","turn_id","message_id","scratchpad_dir","effort","model","context_window","tool_use_id","background_tasks","session_crons"}
for w in sys.argv[2]:
    d=json.load(open(f"{sys.argv[1]}/res{w}.json",encoding="utf-8")); print("=====",w); ch=0
    for t,k,v in d["events"]:
        if k=="mod:chunk":
            ch+=1
            if ch>6: continue
        print(t,k,json.dumps({a:b for a,b in v.items() if a not in drop},ensure_ascii=False)[:420])
    print("chunks",ch)
    for a,b in d["shots"].items():
        if a not in("ready","dialog1"): print("--",a); print(b[-900:])
