# The shared tests of the guest protocol (ADR-0088)

Each implementation reads these files, so that all of them do the same thing. `guest.proto` states the rules; these
files hold examples of them.

## `cases.json`: one message and its verdict

The check of each language judges each case. `at` is the reader: `guest`, `harness` or `effector`. `pieces` are the
bytes of the message, each `times` times. `length` is there when the frame says another length than that of its bytes.
`verdict` is `accept`, or the class of the refusal, with the `paths` of the fields.

## `sessions.json`: a whole exchange

Each session says what each end does with the ORDER of the frames. `run` names the ends that can run it. The guest agent
runs a session by real work: the test sends each `to`, and compares each `from` with what comes. A client runs a session
with a guest agent that the test plays: the test sees each `to` that the client sends, and it sends each `from`.

- `ROOT` in a text is a folder of the test. `files` are the files in it before the session. `after` is what is there
  after it: a text, or `null` for a name that is not there.
- A session starts after a good Hello. With `greeting`, the steps hold the Hello.
- `to` and `from` are a frame, in the JSON form of protobuf. `append` is hex that comes after the message, and the
  length of the frame counts it. `cut` is how many bytes at the end of the frame never come. `toHex` and `fromHex` are
  the bytes of a frame that the JSON form cannot say.
- The steps of one call come in their order. A runner reads a `from` before it sends the next `to`.
- A pid, a time and the words of an Error in a `from` are examples: the guest agent's own are different.
- `giveUp` is a call that the caller of a client gives up. What the client sends then is its own matter. It reads and
  drops the frames of the call until the last one.
- `ends` is the end that closes the connection now, because of the frame before it: `guest`, or `peer` for the client. A
  session with no `ends` is good to its end: the connection serves another call after it, and no other frame came.

`packages/custodian/internal/guestframe/frametest` holds the order rules a second time, for the tests. It judges each
session that a client runs, so a session does not say what `guest.proto` does not.
