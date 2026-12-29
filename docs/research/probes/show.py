import json,sys
for w in sys.argv[2]:
    d=json.load(open(f"{sys.argv[1]}/res{w}.json",encoding="utf-8")); print("=====",w,"raw",d["raw_bytes"])
    for t,k,v in d["events"]:
        v={a:b for a,b in v.items() if a not in("session_id","transcript_path","cwd","hook_event_name","permission_mode","prompt_id","turn_id","message_id","scheduled_tasks")}
        print(t,k,json.dumps(v,ensure_ascii=False)[:330])
