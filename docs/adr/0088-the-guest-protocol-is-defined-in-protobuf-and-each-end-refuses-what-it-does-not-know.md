# The guest protocol is defined in protobuf, and each end refuses what it does not know

The Harness and the Effector are in the Custodian, and all that they do in a Sandbox goes through the guest agent
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md),
[ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). So the protocol of that one connection carries each
tool call, each step of a Handoff and each push. It is also where data of the Sandbox enters the container that holds
the control credential and the container that holds the push keys.

The protocol has three implementations in two languages: the guest agent's server in Go, the Harness's client in
TypeScript and the Effector's client in Go. Two kinds of fault are expensive here. In one, two implementations read one
frame in two ways. In the other, a request loses a word on the way: a rename that must not replace a file, and whose
"must not" the guest agent did not understand, replaces it and answers that all is well.

## Decision

- **One file defines the protocol: `proto/jr2/guest/v1/guest.proto`.** It holds the messages and the limit of each
  value, and in its comments the rules that a message cannot state: the order of the frames of each call, the credit
  window, the bound of each kind of frame, how one value goes with another, and what each end does with a wrong frame.
  The Go types and the TypeScript types are generated from it, and no implementation writes a frame's type or a field's
  name by hand.
- **A request and an answer each have a message of their own.** A frame is a `oneof` of them, so a field of one request
  cannot be in another, and a misspelled field does not compile.
- **Each end refuses what it does not know.** A protobuf decoder accepts a field that it does not know and keeps it
  apart. jr2's reader looks for such a field at each depth of the message, and it ends the connection when it finds one.
  The two ends of a connection are always of one Kit version, because the operator takes the images of a Sandbox, its
  Custodian and its Command pods from one converged ConfigMap that never changes
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). So
  the protocol has no version number, and a change to it keeps no old form. Toward the guest agent the check protects a
  request: a field that it ignored could be the word that keeps a file. From the guest agent an ignored field would give
  Workspace code no power, because each client checks the values that it uses and the calls that it opened. There the
  check finds two ends of different versions, which the operator must never make.
- **Each field is there.** The definition gives each field explicit presence, so a reader can tell an absent field from
  a zero, and it refuses an absent one. An enum's zero is never sent. Where one of two meanings can lose a file or leave
  a process running, the field is an enum and not a boolean: a rename says "fail" or "replace" each time.
- **Each value has a limit, and the definition states it.** A limit is an option of the field: the least and the largest
  number, the length of a text in bytes, the most items of a list, and what a text holds, for example a path beneath a
  root. The check refuses a field that needs a limit and has none, so no limit can be forgotten. A comment could not do
  that: a check that is missing there has no sign. A limit of 64 bits stays in the safe integers of JavaScript, so both
  languages read the same number.
- **One check in each language reads the definition itself, on the bytes and before the decode.** It finds an unknown
  field, a field that is there twice, an absent field, an unnamed enum value and a value outside its limit, at any depth
  of every message. So a new message or a new field needs no code for it. It cannot do that on a decoded message,
  because a decoder loses what the check must find: it takes the last of two values, drops an unknown field of a map's
  entry, cuts a number that is too large, and makes each item of a list that is too long. The check tells a wrong shape
  from a wrong value, because the guest agent answers a request that has a wrong value, and ends the connection on a
  wrong shape.
- **A message has one shape, and each kind has its own bound.** A decoder accepts two members of a `oneof` and takes the
  last. It also makes an object of each name in a list: 64 MiB of empty names took about 800 MB in node, and 4 MiB took
  about 90 MB (measured 2026-12-23). So the reader first finds the one member in the bytes, and checks its length
  against the bound of that kind. Only the answer that is one file's bytes and the answer that is a folder's names may
  be large. The Harness also refuses a kind that the open call cannot get before it holds the rest, so a guest agent
  cannot choose the bound of a large answer for a process. The limit of the list bounds the names, and a large message
  with a list that is too long is refused and not decoded.
- **Both clients follow one rule for a wrong frame: the connection ends.** That includes a frame for a call that is not
  open. The client writes one line in its log, with the reason. A client that gave up on a call reads and drops its
  frames until the last one, so a late frame is not a wrong frame. The guest agent has one rule for a later frame that
  its call cannot take, by its value or by its kind: the call fails, because the guest agent did not do what the frame
  says.
- **A frame is a length and a message.** The reader checks the length before it holds a byte. Bytes travel as they are,
  not as text.
- **What an end holds of an output, and what it does for it, is bounded by the bytes and not by the frames.** The guest
  agent sends a frame for each small write of a program, and each frame costs its reader about 100 bytes besides its
  data. With frames of 1 byte, the Harness held 32 times the bytes of an output (measured 2026-12-24). The Harness joins
  the small parts wherever it holds them. A Pause is a request that Workspace code can ignore, so what comes after it
  has a bound too, and above it the process ends.
- **Shared cases keep the implementations equal.** A folder beside the definition holds messages, each with its verdict,
  for the check of the two languages. It also holds recorded sessions, good and wrong, because the definition does not
  test the order: each session says what each end must do, and the tests of the three implementations read it. For the
  limits, each language makes the cases of every field from the definition, and the other one judges them. Each reader
  in Go also has a fuzz test: no input stops the process. The Harness has a random test in its place, whose rounds are
  the same at each run: no input stops the process, and each call settles. Unit tests with large inputs hold what each
  reader keeps in memory to its bounds.
- **`buf` generates and checks.** The version of `buf` and of the two generators is pinned. The generated files are in
  the repository, so a build of an image and a checkout need no generator. The unit gate generates them again and fails
  when they differ, and it runs `buf lint`. The TypeScript side is generated as JavaScript with type files, because node
  runs jr2's TypeScript with its types removed, and a generated `enum` does not run that way.

## Considered options

- **JSON lines, with the protocol in a comment of the Go server.** Rejected. Each implementation had field names and
  checks of its own, and they had moved apart: for a frame of no open call one client ended the connection and the other
  went on. The server had one struct for the fields of all requests and ignored a field that it did not know, so a
  misspelled `noReplace` replaced the file. Bytes had to travel as base64: in a trial with 64 KiB parts, protobuf was
  about 19 times as fast in Go and 5 times as fast in node.
- **JSON with a strict decoder, and types generated from the Go structs or from JSON Schema.** It needs no runtime
  module in the guest agent, and a person can read a frame. Rejected: the tools for Go and TypeScript do not agree on a
  union, so the part that needs one definition the most would be written by hand twice, and bytes stay base64.
- **zod as the definition.** Rejected. zod defines what a person writes and reviews in jr2, which is a Workflow. No
  person writes a frame, and two of the three implementations are in Go.
- **A fixed binary layout, generated for both languages from a schema by a generator of jr2's own.** Fields in order
  with no tags, so an unknown, an absent or a repeated field cannot be written, and the generated decoder checks each
  bound before it allocates. It needs no module from outside. Rejected: jr2 would own an encoding, a decoder in each
  language and their generator, all at the boundary with the Sandbox, where protobuf's are used and fuzzed by many
  others. The check above closes the same gaps, and what jr2 owns for it in each language is a reader of protobuf's
  numbers and lengths, which decodes nothing.
- **gRPC.** Rejected. The guest agent opens the connection and then serves calls on it, which is the other way round
  from a gRPC server. It would also put an HTTP/2 stack in the guest agent, and in two containers that parse what the
  Sandbox sends.

## Consequences

- **The Go module of jr2's own programs gets its first module from outside.** `google.golang.org/protobuf` is in the
  guest agent and in the Effector. `proxy` does not import it, so it keeps to the standard library
  ([ADR-0005](0005-sandbox-pod-composition.md)). The Harness gets `@bufbuild/protobuf`. A fault in either library is a
  fault in a program that reads data of the Sandbox, so both are pinned, and a bump runs the fuzz tests.
- **A person cannot read a frame.** `buf convert` turns a recorded one into JSON.
- **The protocol starts no terminal.** The guest agent serves a person's shell itself (ADR-0076), so no client asks for
  one.
