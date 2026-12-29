# Lumi protocol 1

Both directions use the same byte stream. A frame begins with a big-endian
uint32 length (4 to 1048576 inclusive, excluding itself), then a big-endian
uint32 channel and the payload. Channel 0 carries UTF-8 JSON, one object per
frame. Other channels carry terminal bytes. Ignore unknown fields.

Send `{"t":"hello","protocol":[1,1],"client":"lumid-cli/0.1.0","device":"name"}`.
The range is inclusive. Expect `{"t":"welcome","protocol":1,"server":"0.1.0","machine":{"id":"…","name":"…","os":"…","arch":"…"}}`
or `{"t":"error","error":{"code":"protocol","message":"…","layer":"connection"}}` and EOF.
Answer `{"t":"ping"}` with `{"t":"pong"}`. The server pings every 10 seconds.
Either end closes after 30 seconds without a frame. Show unknown status until reconnected.

## Commands

Send `{"t":"cmd","id":"unique","op":"thread.send","args":{"to":"thr_…","message":"hello"}}`.
Receive `{"t":"res","id":"unique","ok":true,"result":"msg_…"}` or `ok:false` and an
`error` object as above. Retry with the same id and arguments within 24 hours.

| op | args | result |
|---|---|---|
| status | {} | version, machine, connections, threads |
| thread.create | task, optional harness (instance id), model, effort, cwd, name | thread id |
| thread.send | to, message | message id |
| thread.interrupt, budget.reset | thread | true |
| thread.stop | thread, optional reason | true |
| request.resolve | request (full inbox id), resolution {allow, message?, answers?} | true |
| term.open | thread | channel number |
| term.resize | channel, cols, rows | true |
| term.close | channel | true |

Answers maps question text to the answer. The CLI can also supply top-level
`answers` as an ordered string array. Terminal output starts with a full repaint.
Send raw keystrokes on the same channel. Over 256 KiB of backlog triggers a repaint.
Open a new channel after reconnecting.

## Topics

Send `{"t":"sub","topic":"index","since":42}` or use `thread/<id>`.
A subscription replaces the previous one for that topic. A retained cursor
replays `{"t":"ev","topic":"index","seq":43,"ev":{…}}` strictly after it.
Omit the cursor or send an expired cursor for `{"t":"snapshot","topic":"index","seq":43,"data":{…}}`.
Index data contains `threads` and `inbox` arrays. Each index event replaces one
summary by id including all its inbox entries (absent means empty).
A thread snapshot is an array of core events. Concatenate consecutive pages while
`more:true`. A thread event carries one core event. Continue from the final seq.

`{"t":"delta","topic":"thread/…","item":"…","off":0,"text":"…"}` carries transient
UTF-8 text, coalesced for about 25 ms. Append at the matching byte length, ignore
earlier offsets. The final message event replaces the partial text. On a gap or
`{"t":"reset","topic":"…"}` discard local state and subscribe without a cursor.
