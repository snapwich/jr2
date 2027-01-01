// The guest protocol (ADR-0088): the frames on one connection between a guest agent and one of its two
// peers, the Harness or the Effector of the Workspace's Custodian. This file is its one definition; limit.proto
// holds the option that states a limit. The guest agent opens the connection (ADR-0084). The peer opens calls
// on it, and the guest agent answers.
//
// THE TRUST. Each FromGuest frame is DATA OF THE SANDBOX, or of a Command pod: Workspace code can take the
// guest agent's place. So a peer checks each frame against the calls that it opened, and it checks each
// value before it uses it. A ToGuest frame is the Custodian's word, and the guest agent obeys it.
//
// A FRAME is 4 bytes, the length of the message as an unsigned big-endian number, and then the message:
// ToGuest from the peer, FromGuest from the guest agent. The message is written in one way only: the field
// `call`, and then exactly one field of the `oneof`, which reaches the end of the message. The first 16 bytes
// show that shape, the kind of the frame and its call. So the reader checks a length before it holds that many
// bytes: first against the largest bound, and then against the bound of the kind. The bounds of a message:
//   - the hello, at each peer: 256 bytes;
//   - a MemoryKill and a MemoryPeak, at each peer: 4 KiB;
//   - each other FromGuest at the Harness: 64 MiB for a ReadResult, 26 MiB for a ReaddirResult, and 4 MiB for
//     each other kind;
//   - each other FromGuest at the Effector: 256 KiB;
//   - a ToGuest at the guest agent: 64 MiB.
// The bound of a kind is a bound on memory. A decoder makes an object of each item in a list, so a message of many
// small items takes many times its own length: the most items of the list bound that, and a reader does not decode a
// message above 4 KiB that has a wrong value (below). The bounds of the Harness are far apart, so it also compares
// the kind with the open call before it holds the rest of a frame: only a call that can get a large answer gets one.
//
// A CALL has a number. The peer gives it, from 1 up, and each new call has a larger number than the call
// before it on the connection: no number is used twice. A frame that opens a call and each later frame of
// that call have its number. The call ends with its LAST frame, which the comment of each request names. A
// peer that gives up on a call still reads and drops its frames until the last one.
//
// WHAT ENDS THE CONNECTION, at each end. The two ends no longer agree, so the reader closes the
// connection, and each open call fails:
//   - a length of 0, or a length above the bound;
//   - bytes that are not the message;
//   - a message that is not in the one shape above: two fields of the `oneof` decode with no error, and the
//     last one wins, so the shape is checked first;
//   - text that is not UTF-8;
//   - an unknown field, at any depth of the message (a decoder accepts it: the reader looks for it);
//   - a field, a member of a `oneof` or a key of a map that is there twice, at any depth (a decoder takes the
//     last one);
//   - an absent field, a `oneof` that is not set, or an enum value that is 0 or has no name (below);
//   - at the guest agent: a call number of 0, a new call whose number is not larger than the last one, or
//     a later frame for a call that was never opened;
//   - at a peer: a call number of 0 on an answer, or another number on a Hello or an event; a frame for a call
//     that is not open; a frame that is not an answer to that request or that is out of order; or a wrong value
//     (below), but for the two exceptions that GuardKill and MemoryPeak state.
// A peer never encodes a FromGuest message again: it copies the values that it checked.
// The guest agent answers a request with a wrong VALUE with Error and the code EINVAL, and the connection
// goes on; the start of the frame gives the call. A wrong value in a later frame, or a Signal whose name is no
// signal, fails its call in the same way, because the guest agent cannot do what the frame says: a stream ends, and
// the process group of a Spawn is killed with SIGKILL, and Error comes in the place of Exit. So does a later frame of
// a kind that its call does not take: a Spawn takes Signal, Pause and Resume, and with `stdin` also Stdin and
// StdinEnd; a StreamRead takes Credit and Cancel; a StreamWrite takes Chunk, Close and Cancel. A later frame for a
// call that has ended does nothing, because the two can cross on the way; but a Signal still goes to a process
// group for a time (below). A call with one answer takes no later frame, and one does nothing: the answer says what
// the request did.
//
// EACH FIELD IS THERE. A decoder can tell an absent field from a zero (this file's edition gives each field
// explicit presence), and a writer sets each field, also to 0, false or empty text. An absent field ends the
// connection, at any depth. Only a list and a map have no presence: an empty one is empty. An enum's value 0
// is never sent. It, and a number that this file does not name, end the connection too. So no word of a
// request can be lost on the way.
//
// EACH VALUE HAS A LIMIT, which the option `limit` of its field states (limit.proto): the least and the largest
// number, the length of a text or of bytes in BYTES, the most items of a list or a map, and what a text holds. A
// field that needs a limit and has none is refused, so no limit can be forgotten. A value outside its limit is a
// WRONG VALUE. Each other fault above is a WRONG SHAPE.
//
// ONE CHECK in each language reads this file at run time, and finds each wrong shape and each wrong value in a
// message of any kind, on its bytes, before the decode. So a new message or a new field needs no code for it. The
// limits do not say how one value goes with another, or with the request that it answers. The comments say
// that, and each end checks it itself: the program of a Spawn is not empty, an answer is not longer than the
// `max` of its request, a link has a target and nothing else has one, ETOOLARGE answers only a request with a `max`
// of bytes or of names to read, and the total size of an EnvResult.
//
// AN ANSWER THAT DOES NOT FIT its limits, or the bound of its peer, is Error with the code EOVERFLOW: a file of the
// Sandbox can have such a size, a time or a path, and it must not end the connection.
//
// TEXT is UTF-8. A name or a path on Linux can hold other bytes: the guest agent puts U+FFFD in the place
// of each wrong byte before it sends the text, so such a name can be shown and cannot be opened.
//
// BOTH ENDS ARE OF ONE KIT VERSION: the operator takes the images of a Sandbox, its Custodian and its
// Command pods from one converged ConfigMap, which never changes (ADR-0001). So the protocol has no
// version number, and a change of this file needs no old form beside the new one.

// @generated by protoc-gen-es v2.17.0 with parameter "target=js+dts,import_extension=js"
// @generated from file jr2/guest/v1/guest.proto (package jr2.guest.v1, edition 2023)
/* eslint-disable */

import type { GenEnum, GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";

/**
 * Describes the file jr2/guest/v1/guest.proto.
 */
export declare const file_jr2_guest_v1_guest: GenFile;

/**
 * ToGuest is one frame from the Harness or the Effector to the guest agent.
 *
 * @generated from message jr2.guest.v1.ToGuest
 */
export declare type ToGuest = Message<"jr2.guest.v1.ToGuest"> & {
  /**
   * The number of the call that this frame opens or belongs to.
   *
   * @generated from field: uint32 call = 1;
   */
  call: number;

  /**
   * What the frame says.
   *
   * @generated from oneof jr2.guest.v1.ToGuest.frame
   */
  frame: {
    /**
     * Opens a call: start a process.
     *
     * @generated from field: jr2.guest.v1.Spawn spawn = 2;
     */
    value: Spawn;
    case: "spawn";
  } | {
    /**
     * Of a Spawn: bytes for its stdin.
     *
     * @generated from field: jr2.guest.v1.Stdin stdin = 3;
     */
    value: Stdin;
    case: "stdin";
  } | {
    /**
     * Of a Spawn: its stdin has no more bytes.
     *
     * @generated from field: jr2.guest.v1.StdinEnd stdin_end = 4;
     */
    value: StdinEnd;
    case: "stdinEnd";
  } | {
    /**
     * Of a Spawn: a signal to its process group.
     *
     * @generated from field: jr2.guest.v1.Signal signal = 5;
     */
    value: Signal;
    case: "signal";
  } | {
    /**
     * Of a Spawn: stop the reads of its output.
     *
     * @generated from field: jr2.guest.v1.Pause pause = 6;
     */
    value: Pause;
    case: "pause";
  } | {
    /**
     * Of a Spawn: start the reads of its output again.
     *
     * @generated from field: jr2.guest.v1.Resume resume = 7;
     */
    value: Resume;
    case: "resume";
  } | {
    /**
     * Opens a call: read one whole file.
     *
     * @generated from field: jr2.guest.v1.Read read = 8;
     */
    value: Read;
    case: "read";
  } | {
    /**
     * Opens a call: write one whole file.
     *
     * @generated from field: jr2.guest.v1.Write write = 9;
     */
    value: Write;
    case: "write";
  } | {
    /**
     * Opens a call: what a path is, through its links.
     *
     * @generated from field: jr2.guest.v1.Stat stat = 10;
     */
    value: Stat;
    case: "stat";
  } | {
    /**
     * Opens a call: what a path is, with no link followed.
     *
     * @generated from field: jr2.guest.v1.Lstat lstat = 11;
     */
    value: Lstat;
    case: "lstat";
  } | {
    /**
     * Opens a call: the names in a folder.
     *
     * @generated from field: jr2.guest.v1.Readdir readdir = 12;
     */
    value: Readdir;
    case: "readdir";
  } | {
    /**
     * Opens a call: remove one name.
     *
     * @generated from field: jr2.guest.v1.Unlink unlink = 13;
     */
    value: Unlink;
    case: "unlink";
  } | {
    /**
     * Opens a call: the env that the guest agent started with.
     *
     * @generated from field: jr2.guest.v1.Env env = 14;
     */
    value: Env;
    case: "env";
  } | {
    /**
     * Opens a call: read one file beneath a root, in parts.
     *
     * @generated from field: jr2.guest.v1.StreamRead stream_read = 15;
     */
    value: StreamRead;
    case: "streamRead";
  } | {
    /**
     * Of a StreamRead: more bytes that it may send.
     *
     * @generated from field: jr2.guest.v1.Credit credit = 16;
     */
    value: Credit;
    case: "credit";
  } | {
    /**
     * Opens a call: write one new file beneath a root, in parts.
     *
     * @generated from field: jr2.guest.v1.StreamWrite stream_write = 17;
     */
    value: StreamWrite;
    case: "streamWrite";
  } | {
    /**
     * Of a StreamWrite: its next bytes.
     *
     * @generated from field: jr2.guest.v1.Chunk chunk = 18;
     */
    value: Chunk;
    case: "chunk";
  } | {
    /**
     * Of a StreamWrite: it has no more bytes.
     *
     * @generated from field: jr2.guest.v1.Close close = 19;
     */
    value: Close;
    case: "close";
  } | {
    /**
     * Of a StreamRead or a StreamWrite: end it now.
     *
     * @generated from field: jr2.guest.v1.Cancel cancel = 20;
     */
    value: Cancel;
    case: "cancel";
  } | {
    /**
     * Opens a call: make a folder beneath a root.
     *
     * @generated from field: jr2.guest.v1.Mkdir mkdir = 21;
     */
    value: Mkdir;
    case: "mkdir";
  } | {
    /**
     * Opens a call: move one name beneath a root.
     *
     * @generated from field: jr2.guest.v1.Rename rename = 22;
     */
    value: Rename;
    case: "rename";
  } | {
    /**
     * Opens a call: remove a file, a link or a folder beneath a root.
     *
     * @generated from field: jr2.guest.v1.Remove remove = 23;
     */
    value: Remove;
    case: "remove";
  } | {
    /**
     * Opens a call: set the default ACL of ADR-0005 on a folder beneath a root.
     *
     * @generated from field: jr2.guest.v1.DefaultAcl default_acl = 24;
     */
    value: DefaultAcl;
    case: "defaultAcl";
  } | {
    /**
     * Opens a call, in a Command pod alone: make a file whose text can hold secrets.
     *
     * @generated from field: jr2.guest.v1.FillFile fill_file = 25;
     */
    value: FillFile;
    case: "fillFile";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.ToGuest.
 * Use `create(ToGuestSchema)` to create a new message.
 */
export declare const ToGuestSchema: GenMessage<ToGuest>;

/**
 * FromGuest is one frame from the guest agent to the Harness or the Effector.
 *
 * @generated from message jr2.guest.v1.FromGuest
 */
export declare type FromGuest = Message<"jr2.guest.v1.FromGuest"> & {
  /**
   * The number of the call that this frame answers. 0 for a Hello and for an event, and only for them.
   *
   * @generated from field: uint32 call = 1;
   */
  call: number;

  /**
   * What the frame says.
   *
   * @generated from oneof jr2.guest.v1.FromGuest.frame
   */
  frame: {
    /**
     * The first frame of a connection, and no later one.
     *
     * @generated from field: jr2.guest.v1.Hello hello = 2;
     */
    value: Hello;
    case: "hello";
  } | {
    /**
     * The last frame of a call that failed, of any kind.
     *
     * @generated from field: jr2.guest.v1.Error error = 3;
     */
    value: Error;
    case: "error";
  } | {
    /**
     * The last frame of a Write, an Unlink, a Mkdir, a Rename or a DefaultAcl that was done.
     *
     * @generated from field: jr2.guest.v1.Done done = 4;
     */
    value: Done;
    case: "done";
  } | {
    /**
     * Of a Spawn: the process started.
     *
     * @generated from field: jr2.guest.v1.Started started = 5;
     */
    value: Started;
    case: "started";
  } | {
    /**
     * Of a Spawn: a part of its output.
     *
     * @generated from field: jr2.guest.v1.Output output = 6;
     */
    value: Output;
    case: "output";
  } | {
    /**
     * Of a Spawn: the last frame.
     *
     * @generated from field: jr2.guest.v1.Exit exit = 7;
     */
    value: Exit;
    case: "exit";
  } | {
    /**
     * The last frame of a Read.
     *
     * @generated from field: jr2.guest.v1.ReadResult read_result = 8;
     */
    value: ReadResult;
    case: "readResult";
  } | {
    /**
     * The last frame of a Stat.
     *
     * @generated from field: jr2.guest.v1.StatResult stat_result = 9;
     */
    value: StatResult;
    case: "statResult";
  } | {
    /**
     * The last frame of an Lstat.
     *
     * @generated from field: jr2.guest.v1.LstatResult lstat_result = 10;
     */
    value: LstatResult;
    case: "lstatResult";
  } | {
    /**
     * The last frame of a Readdir.
     *
     * @generated from field: jr2.guest.v1.ReaddirResult readdir_result = 11;
     */
    value: ReaddirResult;
    case: "readdirResult";
  } | {
    /**
     * The last frame of an Env.
     *
     * @generated from field: jr2.guest.v1.EnvResult env_result = 12;
     */
    value: EnvResult;
    case: "envResult";
  } | {
    /**
     * Of a StreamRead: the first answer.
     *
     * @generated from field: jr2.guest.v1.ReadOpened read_opened = 13;
     */
    value: ReadOpened;
    case: "readOpened";
  } | {
    /**
     * Of a StreamRead: the next part.
     *
     * @generated from field: jr2.guest.v1.Part part = 14;
     */
    value: Part;
    case: "part";
  } | {
    /**
     * Of a StreamRead: the last frame.
     *
     * @generated from field: jr2.guest.v1.ReadEnd read_end = 15;
     */
    value: ReadEnd;
    case: "readEnd";
  } | {
    /**
     * Of a StreamWrite: the first answer.
     *
     * @generated from field: jr2.guest.v1.WriteOpened write_opened = 16;
     */
    value: WriteOpened;
    case: "writeOpened";
  } | {
    /**
     * Of a StreamWrite: a chunk was written.
     *
     * @generated from field: jr2.guest.v1.Wrote wrote = 17;
     */
    value: Wrote;
    case: "wrote";
  } | {
    /**
     * Of a StreamWrite: the last frame.
     *
     * @generated from field: jr2.guest.v1.WriteEnd write_end = 18;
     */
    value: WriteEnd;
    case: "writeEnd";
  } | {
    /**
     * The last frame of a Remove.
     *
     * @generated from field: jr2.guest.v1.RemoveResult remove_result = 19;
     */
    value: RemoveResult;
    case: "removeResult";
  } | {
    /**
     * An event, to the Harness alone: the guest agent's memory guard, or the kernel, killed processes.
     *
     * @generated from field: jr2.guest.v1.MemoryKill memory_kill = 20;
     */
    value: MemoryKill;
    case: "memoryKill";
  } | {
    /**
     * An event, to the Harness alone: the largest memory use so far.
     *
     * @generated from field: jr2.guest.v1.MemoryPeak memory_peak = 21;
     */
    value: MemoryPeak;
    case: "memoryPeak";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.FromGuest.
 * Use `create(FromGuestSchema)` to create a new message.
 */
export declare const FromGuestSchema: GenMessage<FromGuest>;

/**
 * Hello says which pod the connection is from. The peer compares it in constant time, and closes a
 * connection whose hello is wrong or late with no answer (ADR-0084).
 *
 * @generated from message jr2.guest.v1.Hello
 */
export declare type Hello = Message<"jr2.guest.v1.Hello"> & {
  /**
   * The value of this listener for this pod: 1 to 200 characters of `A-Za-z0-9._~+/=-`.
   *
   * @generated from field: string value = 1;
   */
  value: string;
};

/**
 * Describes the message jr2.guest.v1.Hello.
 * Use `create(HelloSchema)` to create a new message.
 */
export declare const HelloSchema: GenMessage<Hello>;

/**
 * Error is the last frame of a call that failed.
 *
 * @generated from message jr2.guest.v1.Error
 */
export declare type Error = Message<"jr2.guest.v1.Error"> & {
  /**
   * An errno by its C name (ENOENT), or one of the guest agent's own codes, which no errno has:
   *   ETOOLARGE  the file or the folder is larger than the `max` of the request: of a Read, a Readdir or a
   *              StreamRead, and of no other one. A peer ends the connection when another request gets it;
   *   ENOTREG    the path is a FIFO, a socket or a device, and the request reads or writes only a file.
   * `E` and then 1 to 20 characters of `A-Z` and `0-9`.
   *
   * @generated from field: string code = 1;
   */
  code: string;

  /**
   * The reason, in words for a person. It can be empty. The guest agent cuts it to 64 KiB, and a peer cuts it to
   * its own bound.
   *
   * @generated from field: string message = 2;
   */
  message: string;
};

/**
 * Describes the message jr2.guest.v1.Error.
 * Use `create(ErrorSchema)` to create a new message.
 */
export declare const ErrorSchema: GenMessage<Error>;

/**
 * Done says that the call was done, and nothing more.
 *
 * @generated from message jr2.guest.v1.Done
 */
export declare type Done = Message<"jr2.guest.v1.Done"> & {
};

/**
 * Describes the message jr2.guest.v1.Done.
 * Use `create(DoneSchema)` to create a new message.
 */
export declare const DoneSchema: GenMessage<Done>;

/**
 * Spawn starts a process, in a process group of its own, with pipes for its output. The answers: Error,
 * when it did not start; or Started, each Output, and Exit, the last frame. Error in the place of Exit says that a
 * later frame of the call was wrong (above).
 *
 * @generated from message jr2.guest.v1.Spawn
 */
export declare type Spawn = Message<"jr2.guest.v1.Spawn"> & {
  /**
   * The program and its arguments: at least one, and the first is not empty. The guest agent finds the
   * first on the `PATH` of `env`. The limits here and of `env` are above what Linux can start, so a program with
   * too many or too long arguments is still Linux's own E2BIG.
   *
   * @generated from field: repeated string argv = 1;
   */
  argv: string[];

  /**
   * The env of the process. The guest agent adds the end of `PATH` and git's default identity (ADR-0037),
   * and nothing else of its own env.
   *
   * @generated from field: map<string, string> env = 2;
   */
  env: { [key: string]: string };

  /**
   * The folder that the process starts in, absolute.
   *
   * @generated from oneof jr2.guest.v1.Spawn.folder
   */
  folder: {
    /**
     * This one. The guest agent follows each link of the path.
     *
     * @generated from field: string cwd = 3;
     */
    value: string;
    case: "cwd";
  } | {
    /**
     * This one, and no part of the path is a link. The guest agent opens the folder with openat2(2), and the process
     * starts in the folder that it opened, so a link that a program puts there later has no effect. A link is ELOOP,
     * and a kernel with no openat2 is ENOSYS. The peer names a folder in this way after it judged the path.
     *
     * @generated from field: string cwd_no_link = 10;
     */
    value: string;
    case: "cwdNoLink";
  } | { case: undefined; value?: undefined };

  /**
   * True: its stdin is a pipe, which Stdin and StdinEnd use. False: its stdin is /dev/null.
   *
   * @generated from field: bool stdin = 4;
   */
  stdin: boolean;

  /**
   * What becomes of the process group when the connection ends.
   *
   * @generated from field: jr2.guest.v1.AtEnd at_end = 5;
   */
  atEnd: AtEnd;

  /**
   * The oom_score_adj of the process (ADR-0061).
   *
   * @generated from oneof jr2.guest.v1.Spawn.oom
   */
  oom: {
    /**
     * This value, -1000 to 1000.
     *
     * @generated from field: int32 oom_score_adj = 6;
     */
    value: number;
    case: "oomScoreAdj";
  } | {
    /**
     * The one that it inherits.
     *
     * @generated from field: jr2.guest.v1.Inherit oom_inherit = 9;
     */
    value: Inherit;
    case: "oomInherit";
  } | { case: undefined; value?: undefined };

  /**
   * True: the process is a guest harness's own (ADR-0086), and the memory guard spares it, but not its
   * descendants (ADR-0061). False: the guard spares nothing of this spawn. True is EINVAL on the
   * Effector's connection and in a Command pod.
   *
   * @generated from field: bool guest_harness = 7;
   */
  guestHarness: boolean;

  /**
   * Env variables whose values the guest agent takes from the pod's secret files, so that no value is in
   * a frame (ADR-0068). A name may not be in `env` too. EINVAL where the pod is not a Command pod.
   *
   * @generated from field: map<string, jr2.guest.v1.SecretRef> secret_env = 8;
   */
  secretEnv: { [key: string]: SecretRef };
};

/**
 * Describes the message jr2.guest.v1.Spawn.
 * Use `create(SpawnSchema)` to create a new message.
 */
export declare const SpawnSchema: GenMessage<Spawn>;

/**
 * Inherit says that a process takes a value from the guest agent, its parent.
 *
 * @generated from message jr2.guest.v1.Inherit
 */
export declare type Inherit = Message<"jr2.guest.v1.Inherit"> & {
};

/**
 * Describes the message jr2.guest.v1.Inherit.
 * Use `create(InheritSchema)` to create a new message.
 */
export declare const InheritSchema: GenMessage<Inherit>;

/**
 * SecretRef names one secret file of a Command pod: a name of 1 to 253 characters of `A-Za-z0-9._-`, with
 * no `.` first. A file that is not there is ENOENT. A file of more than 1 MiB, or with a NUL, is EINVAL.
 *
 * @generated from message jr2.guest.v1.SecretRef
 */
export declare type SecretRef = Message<"jr2.guest.v1.SecretRef"> & {
  /**
   * What the variable gets.
   *
   * @generated from oneof jr2.guest.v1.SecretRef.give
   */
  give: {
    /**
     * The value of the secret of this name, with one newline at its end taken off.
     *
     * @generated from field: string value_of = 1;
     */
    value: string;
    case: "valueOf";
  } | {
    /**
     * The path of the file of the secret of this name.
     *
     * @generated from field: string path_of = 2;
     */
    value: string;
    case: "pathOf";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.SecretRef.
 * Use `create(SecretRefSchema)` to create a new message.
 */
export declare const SecretRefSchema: GenMessage<SecretRef>;

/**
 * Stdin gives bytes to the stdin of a Spawn with `stdin`. The guest agent holds what the process does not read yet, at
 * most 64 MiB: a Stdin that would pass that is EINVAL, and so is one after StdinEnd. What comes after the process
 * closed its stdin goes nowhere.
 *
 * @generated from message jr2.guest.v1.Stdin
 */
export declare type Stdin = Message<"jr2.guest.v1.Stdin"> & {
  /**
   * The bytes, at most 1 MiB.
   *
   * @generated from field: bytes data = 1;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.Stdin.
 * Use `create(StdinSchema)` to create a new message.
 */
export declare const StdinSchema: GenMessage<Stdin>;

/**
 * StdinEnd closes the stdin of a Spawn, after the bytes that came before it. A second one does nothing.
 *
 * @generated from message jr2.guest.v1.StdinEnd
 */
export declare type StdinEnd = Message<"jr2.guest.v1.StdinEnd"> & {
};

/**
 * Describes the message jr2.guest.v1.StdinEnd.
 * Use `create(StdinEndSchema)` to create a new message.
 */
export declare const StdinEndSchema: GenMessage<StdinEnd>;

/**
 * Signal sends a signal to the process group of a Spawn. The group can live longer than its first process:
 * for 5 minutes after Exit, a Signal still goes to it. A group that has ended takes nothing.
 *
 * @generated from message jr2.guest.v1.Signal
 */
export declare type Signal = Message<"jr2.guest.v1.Signal"> & {
  /**
   * The signal's name on Linux: `SIGTERM`.
   *
   * @generated from field: string name = 1;
   */
  name: string;
};

/**
 * Describes the message jr2.guest.v1.Signal.
 * Use `create(SignalSchema)` to create a new message.
 */
export declare const SignalSchema: GenMessage<Signal>;

/**
 * Pause stops the reads of a Spawn's output. Its pipes fill, and then its writes wait. The output that the
 * guest agent read before the Pause still comes, and so does what is on the way. A peer whose reader does not read
 * bounds what it holds of the output, and ends the process when more than that comes: the Harness holds 16 MiB.
 *
 * @generated from message jr2.guest.v1.Pause
 */
export declare type Pause = Message<"jr2.guest.v1.Pause"> & {
};

/**
 * Describes the message jr2.guest.v1.Pause.
 * Use `create(PauseSchema)` to create a new message.
 */
export declare const PauseSchema: GenMessage<Pause>;

/**
 * Resume starts the reads of a Spawn's output again.
 *
 * @generated from message jr2.guest.v1.Resume
 */
export declare type Resume = Message<"jr2.guest.v1.Resume"> & {
};

/**
 * Describes the message jr2.guest.v1.Resume.
 * Use `create(ResumeSchema)` to create a new message.
 */
export declare const ResumeSchema: GenMessage<Resume>;

/**
 * Started says that the process of a Spawn runs.
 *
 * @generated from message jr2.guest.v1.Started
 */
export declare type Started = Message<"jr2.guest.v1.Started"> & {
  /**
   * Its process id in the pod: 2 or more. It names a process of the Sandbox, and nothing outside it.
   *
   * @generated from field: uint32 pid = 1;
   */
  pid: number;
};

/**
 * Describes the message jr2.guest.v1.Started.
 * Use `create(StartedSchema)` to create a new message.
 */
export declare const StartedSchema: GenMessage<Started>;

/**
 * Output is a part of a Spawn's output.
 *
 * @generated from message jr2.guest.v1.Output
 */
export declare type Output = Message<"jr2.guest.v1.Output"> & {
  /**
   * Where the process wrote it.
   *
   * @generated from field: jr2.guest.v1.OutputStream stream = 1;
   */
  stream: OutputStream;

  /**
   * The bytes: 1 to 64 KiB.
   *
   * @generated from field: bytes data = 2;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.Output.
 * Use `create(OutputSchema)` to create a new message.
 */
export declare const OutputSchema: GenMessage<Output>;

/**
 * Exit is the last frame of a Spawn that started. It comes when the process has ended and its pipes have
 * ended, or were quiet for a short time: a background process that holds the pipes does not hold the call.
 *
 * @generated from message jr2.guest.v1.Exit
 */
export declare type Exit = Message<"jr2.guest.v1.Exit"> & {
  /**
   * How the process ended.
   *
   * @generated from oneof jr2.guest.v1.Exit.end
   */
  end: {
    /**
     * Its exit code, 0 to 255.
     *
     * @generated from field: uint32 code = 1;
     */
    value: number;
    case: "code";
  } | {
    /**
     * The name of the signal that ended it: `SIG` and then 1 to 10 characters of `A-Z` and `0-9`.
     *
     * @generated from field: string signal = 2;
     */
    value: string;
    case: "signal";
  } | {
    /**
     * The guest agent could not read how it ended. A peer never takes this as success.
     *
     * @generated from field: jr2.guest.v1.ExitUnknown unknown = 3;
     */
    value: ExitUnknown;
    case: "unknown";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.Exit.
 * Use `create(ExitSchema)` to create a new message.
 */
export declare const ExitSchema: GenMessage<Exit>;

/**
 * ExitUnknown says that the guest agent has no exit status of a process that ended.
 *
 * @generated from message jr2.guest.v1.ExitUnknown
 */
export declare type ExitUnknown = Message<"jr2.guest.v1.ExitUnknown"> & {
};

/**
 * Describes the message jr2.guest.v1.ExitUnknown.
 * Use `create(ExitUnknownSchema)` to create a new message.
 */
export declare const ExitUnknownSchema: GenMessage<ExitUnknown>;

/**
 * Read reads one whole regular file. The answer: ReadResult or Error.
 *
 * @generated from message jr2.guest.v1.Read
 */
export declare type Read = Message<"jr2.guest.v1.Read"> & {
  /**
   * The file.
   *
   * @generated from field: string path = 1;
   */
  path: string;

  /**
   * The most bytes: 0 or more. A longer file is ETOOLARGE, and none of its bytes are sent. So is a file of more
   * than 63 MiB, for each `max`: the limit of a ReadResult, which leaves room in the frame.
   *
   * @generated from field: uint64 max = 2;
   */
  max: bigint;
};

/**
 * Describes the message jr2.guest.v1.Read.
 * Use `create(ReadSchema)` to create a new message.
 */
export declare const ReadSchema: GenMessage<Read>;

/**
 * ReadResult is the last frame of a Read.
 *
 * @generated from message jr2.guest.v1.ReadResult
 */
export declare type ReadResult = Message<"jr2.guest.v1.ReadResult"> & {
  /**
   * The whole file: at most the `max` of the Read, and at most 63 MiB. Empty: the file is empty.
   *
   * @generated from field: bytes data = 1;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.ReadResult.
 * Use `create(ReadResultSchema)` to create a new message.
 */
export declare const ReadResultSchema: GenMessage<ReadResult>;

/**
 * Write writes one whole regular file, and makes its missing folders first. It replaces what the file held.
 * The answer: Done or Error.
 *
 * @generated from message jr2.guest.v1.Write
 */
export declare type Write = Message<"jr2.guest.v1.Write"> & {
  /**
   * The file.
   *
   * @generated from field: string path = 1;
   */
  path: string;

  /**
   * All that the file holds after the call, at most 63 MiB. Empty: an empty file.
   *
   * @generated from field: bytes data = 2;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.Write.
 * Use `create(WriteSchema)` to create a new message.
 */
export declare const WriteSchema: GenMessage<Write>;

/**
 * Stat asks what a path is. The answer: StatResult or Error.
 *
 * @generated from message jr2.guest.v1.Stat
 */
export declare type Stat = Message<"jr2.guest.v1.Stat"> & {
  /**
   * The path.
   *
   * @generated from field: string path = 1;
   */
  path: string;
};

/**
 * Describes the message jr2.guest.v1.Stat.
 * Use `create(StatSchema)` to create a new message.
 */
export declare const StatSchema: GenMessage<Stat>;

/**
 * StatResult is the last frame of a Stat.
 *
 * @generated from message jr2.guest.v1.StatResult
 */
export declare type StatResult = Message<"jr2.guest.v1.StatResult"> & {
  /**
   * What the path is.
   *
   * @generated from field: jr2.guest.v1.StatKind kind = 1;
   */
  kind: StatKind;

  /**
   * Its size in bytes.
   *
   * @generated from field: uint64 size = 2;
   */
  size: bigint;

  /**
   * When it was last changed, in milliseconds since 1970. A time before 1970 is below 0.
   *
   * @generated from field: int64 mtime_ms = 3;
   */
  mtimeMs: bigint;

  /**
   * The path with each link resolved: absolute, at most 4096 bytes, with no NUL.
   *
   * @generated from field: string realpath = 4;
   */
  realpath: string;
};

/**
 * Describes the message jr2.guest.v1.StatResult.
 * Use `create(StatResultSchema)` to create a new message.
 */
export declare const StatResultSchema: GenMessage<StatResult>;

/**
 * Lstat asks what a path is, and does not follow a link that the path names. The answer: LstatResult or
 * Error.
 *
 * @generated from message jr2.guest.v1.Lstat
 */
export declare type Lstat = Message<"jr2.guest.v1.Lstat"> & {
  /**
   * The path.
   *
   * @generated from field: string path = 1;
   */
  path: string;
};

/**
 * Describes the message jr2.guest.v1.Lstat.
 * Use `create(LstatSchema)` to create a new message.
 */
export declare const LstatSchema: GenMessage<Lstat>;

/**
 * LstatResult is the last frame of an Lstat.
 *
 * @generated from message jr2.guest.v1.LstatResult
 */
export declare type LstatResult = Message<"jr2.guest.v1.LstatResult"> & {
  /**
   * What the path is.
   *
   * @generated from field: jr2.guest.v1.FileKind kind = 1;
   */
  kind: FileKind;

  /**
   * Its size in bytes.
   *
   * @generated from field: uint64 size = 2;
   */
  size: bigint;

  /**
   * When it was last changed, in milliseconds since 1970. A time before 1970 is below 0.
   *
   * @generated from field: int64 mtime_ms = 3;
   */
  mtimeMs: bigint;

  /**
   * The text that a link holds, with no NUL. Empty for each other kind, and only there: a link with no text, which a
   * FUSE file system can give, is Error with EOVERFLOW. Linux holds at most 4096
   * bytes, and each wrong byte becomes U+FFFD, which is 3 bytes: so at most 12288.
   *
   * @generated from field: string target = 4;
   */
  target: string;
};

/**
 * Describes the message jr2.guest.v1.LstatResult.
 * Use `create(LstatResultSchema)` to create a new message.
 */
export declare const LstatResultSchema: GenMessage<LstatResult>;

/**
 * Readdir asks for the names in a folder. The answer: ReaddirResult or Error.
 *
 * @generated from message jr2.guest.v1.Readdir
 */
export declare type Readdir = Message<"jr2.guest.v1.Readdir"> & {
  /**
   * The folder.
   *
   * @generated from field: string path = 1;
   */
  path: string;

  /**
   * The most names: 0 to 100,001. A folder with more is ETOOLARGE, and none of its names are sent. The largest is
   * what a Handoff lists: 100,000 Git LFS objects, and one name more to see that there are too many.
   *
   * @generated from field: uint32 max = 2;
   */
  max: number;
};

/**
 * Describes the message jr2.guest.v1.Readdir.
 * Use `create(ReaddirSchema)` to create a new message.
 */
export declare const ReaddirSchema: GenMessage<Readdir>;

/**
 * ReaddirResult is the last frame of a Readdir.
 *
 * @generated from message jr2.guest.v1.ReaddirResult
 */
export declare type ReaddirResult = Message<"jr2.guest.v1.ReaddirResult"> & {
  /**
   * The names, at most the `max` of the Readdir. The guest agent sorts them by their bytes. A peer does not check
   * that, and takes a name that is there two times: U+FFFD and the cut can make two names one. No name is empty, `.` or `..`, or holds a `/` or a
   * NUL, and each is at most 255 bytes, the longest name on Linux: a name that U+FFFD makes longer is cut. The most
   * names, each at its longest, fit in the bound of the frame.
   *
   * @generated from field: repeated string names = 1;
   */
  names: string[];
};

/**
 * Describes the message jr2.guest.v1.ReaddirResult.
 * Use `create(ReaddirResultSchema)` to create a new message.
 */
export declare const ReaddirResultSchema: GenMessage<ReaddirResult>;

/**
 * Unlink removes one name. It never removes a folder, and never what a link names. The answer: Done or
 * Error.
 *
 * @generated from message jr2.guest.v1.Unlink
 */
export declare type Unlink = Message<"jr2.guest.v1.Unlink"> & {
  /**
   * The path.
   *
   * @generated from field: string path = 1;
   */
  path: string;
};

/**
 * Describes the message jr2.guest.v1.Unlink.
 * Use `create(UnlinkSchema)` to create a new message.
 */
export declare const UnlinkSchema: GenMessage<Unlink>;

/**
 * Env asks for the env that the guest agent started with. The answer: EnvResult or Error.
 *
 * @generated from message jr2.guest.v1.Env
 */
export declare type Env = Message<"jr2.guest.v1.Env"> & {
};

/**
 * Describes the message jr2.guest.v1.Env.
 * Use `create(EnvSchema)` to create a new message.
 */
export declare const EnvSchema: GenMessage<Env>;

/**
 * EnvResult is the last frame of an Env.
 *
 * @generated from message jr2.guest.v1.EnvResult
 */
export declare type EnvResult = Message<"jr2.guest.v1.EnvResult"> & {
  /**
   * The env, less each name that starts with `JR2_GUEST_`. At most 4096 names; a name has 1 to 1024
   * bytes and no `=`; a value has at most 128 KiB; and no NUL. Each name and value with 2 bytes more for each
   * variable have at most 2 MiB together.
   *
   * @generated from field: map<string, string> env = 1;
   */
  env: { [key: string]: string };
};

/**
 * Describes the message jr2.guest.v1.EnvResult.
 * Use `create(EnvResultSchema)` to create a new message.
 */
export declare const EnvResultSchema: GenMessage<EnvResult>;

/**
 * StreamRead reads one regular file in parts. The answers: ReadOpened, each Part, and ReadEnd, the last
 * frame; or Error at any point, which is then the last frame.
 *
 * The flow is a credit window. The guest agent sends no more bytes in all than `window` and each Credit
 * gave. It reads one byte ahead while it has no credit, so ReadEnd comes as soon as the file ends.
 *
 * @generated from message jr2.guest.v1.StreamRead
 */
export declare type StreamRead = Message<"jr2.guest.v1.StreamRead"> & {
  /**
   * The root.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The file beneath it.
   *
   * @generated from field: string path = 2;
   */
  path: string;

  /**
   * The most bytes: 0 or more. A file that is longer at the open is ETOOLARGE in the place of ReadOpened. A
   * file that grows past it is ETOOLARGE in the place of the part that would pass it.
   *
   * @generated from field: uint64 max = 3;
   */
  max: bigint;

  /**
   * The first credit in bytes, at most 1 GiB. 0: nothing is sent before a Credit.
   *
   * @generated from field: uint32 window = 4;
   */
  window: number;
};

/**
 * Describes the message jr2.guest.v1.StreamRead.
 * Use `create(StreamReadSchema)` to create a new message.
 */
export declare const StreamReadSchema: GenMessage<StreamRead>;

/**
 * Credit lets a StreamRead send more bytes.
 *
 * @generated from message jr2.guest.v1.Credit
 */
export declare type Credit = Message<"jr2.guest.v1.Credit"> & {
  /**
   * How many more: 1 to 1 GiB.
   *
   * @generated from field: uint32 bytes = 1;
   */
  bytes: number;
};

/**
 * Describes the message jr2.guest.v1.Credit.
 * Use `create(CreditSchema)` to create a new message.
 */
export declare const CreditSchema: GenMessage<Credit>;

/**
 * ReadOpened is the first answer of a StreamRead.
 *
 * @generated from message jr2.guest.v1.ReadOpened
 */
export declare type ReadOpened = Message<"jr2.guest.v1.ReadOpened"> & {
  /**
   * The size of the file at the open, at most the `max` of the StreamRead.
   *
   * @generated from field: uint64 size = 1;
   */
  size: bigint;

  /**
   * How many names the file has: 1 or more, or 0 for a file that was removed since its open. The peer
   * judges a file with more than one name.
   *
   * @generated from field: uint64 links = 2;
   */
  links: bigint;
};

/**
 * Describes the message jr2.guest.v1.ReadOpened.
 * Use `create(ReadOpenedSchema)` to create a new message.
 */
export declare const ReadOpenedSchema: GenMessage<ReadOpened>;

/**
 * Part is the next bytes of a StreamRead.
 *
 * @generated from message jr2.guest.v1.Part
 */
export declare type Part = Message<"jr2.guest.v1.Part"> & {
  /**
   * The bytes: 1 to 64 KiB, and never more than the credit that is left.
   *
   * @generated from field: bytes data = 1;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.Part.
 * Use `create(PartSchema)` to create a new message.
 */
export declare const PartSchema: GenMessage<Part>;

/**
 * ReadEnd is the last frame of a StreamRead that reached the end of its file.
 *
 * @generated from message jr2.guest.v1.ReadEnd
 */
export declare type ReadEnd = Message<"jr2.guest.v1.ReadEnd"> & {
  /**
   * How many bytes the parts held in all. The peer compares it with its own count.
   *
   * @generated from field: uint64 total = 1;
   */
  total: bigint;
};

/**
 * Describes the message jr2.guest.v1.ReadEnd.
 * Use `create(ReadEndSchema)` to create a new message.
 */
export declare const ReadEndSchema: GenMessage<ReadEnd>;

/**
 * StreamWrite makes one new file and writes it in parts, in a folder that is there. A name that is there,
 * also a link, is EEXIST. The answers: WriteOpened, one Wrote for each Chunk, and WriteEnd, the last frame,
 * after a Close; or Error at any point, which is then the last frame. A StreamWrite that ends in any way but
 * WriteEnd removes the file that it made.
 *
 * @generated from message jr2.guest.v1.StreamWrite
 */
export declare type StreamWrite = Message<"jr2.guest.v1.StreamWrite"> & {
  /**
   * The root.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The file beneath it.
   *
   * @generated from field: string path = 2;
   */
  path: string;

  /**
   * The mode of the file, 1 to 0777 (octal), before the umask.
   *
   * @generated from field: uint32 mode = 3;
   */
  mode: number;
};

/**
 * Describes the message jr2.guest.v1.StreamWrite.
 * Use `create(StreamWriteSchema)` to create a new message.
 */
export declare const StreamWriteSchema: GenMessage<StreamWrite>;

/**
 * Chunk is the next bytes of a StreamWrite. At most 64 chunks may wait to be written: one more is EINVAL,
 * because the peer sends only a window ahead of the counts of Wrote. So is a chunk after the Close.
 *
 * @generated from message jr2.guest.v1.Chunk
 */
export declare type Chunk = Message<"jr2.guest.v1.Chunk"> & {
  /**
   * The bytes: 1 to 1 MiB.
   *
   * @generated from field: bytes data = 1;
   */
  data: Uint8Array;
};

/**
 * Describes the message jr2.guest.v1.Chunk.
 * Use `create(ChunkSchema)` to create a new message.
 */
export declare const ChunkSchema: GenMessage<Chunk>;

/**
 * Close ends a StreamWrite and keeps its file. A second one does nothing.
 *
 * @generated from message jr2.guest.v1.Close
 */
export declare type Close = Message<"jr2.guest.v1.Close"> & {
};

/**
 * Describes the message jr2.guest.v1.Close.
 * Use `create(CloseSchema)` to create a new message.
 */
export declare const CloseSchema: GenMessage<Close>;

/**
 * Cancel ends a StreamRead or a StreamWrite now, with Error and the code ECANCELED.
 *
 * @generated from message jr2.guest.v1.Cancel
 */
export declare type Cancel = Message<"jr2.guest.v1.Cancel"> & {
};

/**
 * Describes the message jr2.guest.v1.Cancel.
 * Use `create(CancelSchema)` to create a new message.
 */
export declare const CancelSchema: GenMessage<Cancel>;

/**
 * WriteOpened says that a StreamWrite made its file.
 *
 * @generated from message jr2.guest.v1.WriteOpened
 */
export declare type WriteOpened = Message<"jr2.guest.v1.WriteOpened"> & {
};

/**
 * Describes the message jr2.guest.v1.WriteOpened.
 * Use `create(WriteOpenedSchema)` to create a new message.
 */
export declare const WriteOpenedSchema: GenMessage<WriteOpened>;

/**
 * Wrote says that one Chunk of a StreamWrite is written whole.
 *
 * @generated from message jr2.guest.v1.Wrote
 */
export declare type Wrote = Message<"jr2.guest.v1.Wrote"> & {
  /**
   * How many bytes are written in all: 1 or more, because no Chunk is empty.
   *
   * @generated from field: uint64 total = 1;
   */
  total: bigint;
};

/**
 * Describes the message jr2.guest.v1.Wrote.
 * Use `create(WroteSchema)` to create a new message.
 */
export declare const WroteSchema: GenMessage<Wrote>;

/**
 * WriteEnd is the last frame of a StreamWrite: its file is closed and kept.
 *
 * @generated from message jr2.guest.v1.WriteEnd
 */
export declare type WriteEnd = Message<"jr2.guest.v1.WriteEnd"> & {
  /**
   * How many bytes the file got in all. The peer compares it with its own count.
   *
   * @generated from field: uint64 total = 1;
   */
  total: bigint;
};

/**
 * Describes the message jr2.guest.v1.WriteEnd.
 * Use `create(WriteEndSchema)` to create a new message.
 */
export declare const WriteEndSchema: GenMessage<WriteEnd>;

/**
 * Mkdir makes a folder and each missing folder above it. Each part that is there must be a folder. The
 * answer: Done or Error.
 *
 * @generated from message jr2.guest.v1.Mkdir
 */
export declare type Mkdir = Message<"jr2.guest.v1.Mkdir"> & {
  /**
   * The root.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The folder beneath it.
   *
   * @generated from field: string path = 2;
   */
  path: string;
};

/**
 * Describes the message jr2.guest.v1.Mkdir.
 * Use `create(MkdirSchema)` to create a new message.
 */
export declare const MkdirSchema: GenMessage<Mkdir>;

/**
 * Rename moves one name. A link moves as a link. The answer: Done or Error.
 *
 * @generated from message jr2.guest.v1.Rename
 */
export declare type Rename = Message<"jr2.guest.v1.Rename"> & {
  /**
   * The root of both paths.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The name that is there.
   *
   * @generated from field: string from = 2;
   */
  from: string;

  /**
   * The name that it gets.
   *
   * @generated from field: string to = 3;
   */
  to: string;

  /**
   * What becomes of a name that is at `to`.
   *
   * @generated from field: jr2.guest.v1.IfThere if_there = 4;
   */
  ifThere: IfThere;
};

/**
 * Describes the message jr2.guest.v1.Rename.
 * Use `create(RenameSchema)` to create a new message.
 */
export declare const RenameSchema: GenMessage<Rename>;

/**
 * Remove removes a file, a link, or a folder with all that it holds, to a depth of 256. It follows no link
 * and crosses no mount. The answer: RemoveResult or Error.
 *
 * @generated from message jr2.guest.v1.Remove
 */
export declare type Remove = Message<"jr2.guest.v1.Remove"> & {
  /**
   * The root.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The name beneath it.
   *
   * @generated from field: string path = 2;
   */
  path: string;

  /**
   * The most names to remove in this call: 1 or more. So no call waits on a whole tree.
   *
   * @generated from field: uint32 max = 3;
   */
  max: number;
};

/**
 * Describes the message jr2.guest.v1.Remove.
 * Use `create(RemoveSchema)` to create a new message.
 */
export declare const RemoveSchema: GenMessage<Remove>;

/**
 * RemoveResult is the last frame of a Remove.
 *
 * @generated from message jr2.guest.v1.RemoveResult
 */
export declare type RemoveResult = Message<"jr2.guest.v1.RemoveResult"> & {
  /**
   * What the Remove left.
   *
   * @generated from field: jr2.guest.v1.Removed removed = 1;
   */
  removed: Removed;
};

/**
 * Describes the message jr2.guest.v1.RemoveResult.
 * Use `create(RemoveResultSchema)` to create a new message.
 */
export declare const RemoveResultSchema: GenMessage<RemoveResult>;

/**
 * DefaultAcl sets the default ACL `u::rwx,g::rwx,o::r-x` on a folder (ADR-0005). A file system with no POSIX
 * ACL is ENOTSUP. The answer: Done or Error.
 *
 * @generated from message jr2.guest.v1.DefaultAcl
 */
export declare type DefaultAcl = Message<"jr2.guest.v1.DefaultAcl"> & {
  /**
   * The root.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The folder beneath it.
   *
   * @generated from field: string path = 2;
   */
  path: string;
};

/**
 * Describes the message jr2.guest.v1.DefaultAcl.
 * Use `create(DefaultAclSchema)` to create a new message.
 */
export declare const DefaultAclSchema: GenMessage<DefaultAcl>;

/**
 * FillFile makes one new file of `files` of a command: one of the form `{ to, text }`, whose text the author wrote
 * and which can hold secrets (ADR-0068). The text comes in parts, and a secret is a name and never a value. The guest
 * agent reads each value from the pod's secret files, as for `value_of` of a SecretRef, and writes the parts one after
 * the other with nothing between them. The file has the mode 0644, whatever the umask is. The folder of the file is
 * there, and a name that is there, also a link, is EEXIST. A FillFile that fails leaves no file. EINVAL where the pod
 * is not a Command pod, and when the parts hold more than 1 MiB of literal text in all. The answer: Done or Error. No
 * answer says the size or a hash of the file, and no Error holds a value, because each one tells something about a
 * secret.
 * A `from` file of a command needs no request of its own. The Effector reads it from the Sandbox's guest agent with a
 * StreamRead, where ReadOpened gives the count of its hard links, and writes it here with a StreamWrite of the mode
 * 0644. It makes the sha256 of the bytes on the way and compares it before it sends a Spawn.
 *
 * @generated from message jr2.guest.v1.FillFile
 */
export declare type FillFile = Message<"jr2.guest.v1.FillFile"> & {
  /**
   * The root of the path: the folder that the guest agent's peer made for the files of the command.
   *
   * @generated from field: string root = 1;
   */
  root: string;

  /**
   * The file, beneath the root: the `to` of the entry.
   *
   * @generated from field: string path = 2;
   */
  path: string;

  /**
   * The text, in its order. None makes an empty file.
   *
   * @generated from field: repeated jr2.guest.v1.FillPart parts = 3;
   */
  parts: FillPart[];
};

/**
 * Describes the message jr2.guest.v1.FillFile.
 * Use `create(FillFileSchema)` to create a new message.
 */
export declare const FillFileSchema: GenMessage<FillFile>;

/**
 * FillPart is one part of the text of a FillFile.
 *
 * @generated from message jr2.guest.v1.FillPart
 */
export declare type FillPart = Message<"jr2.guest.v1.FillPart"> & {
  /**
   * What the part is.
   *
   * @generated from oneof jr2.guest.v1.FillPart.part
   */
  part: {
    /**
     * Literal text of the author.
     *
     * @generated from field: string text = 1;
     */
    value: string;
    case: "text";
  } | {
    /**
     * The value of the secret of this name, with one newline at its end taken off. A secret that is not there is
     * ENOENT.
     *
     * @generated from field: string secret = 2;
     */
    value: string;
    case: "secret";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.FillPart.
 * Use `create(FillPartSchema)` to create a new message.
 */
export declare const FillPartSchema: GenMessage<FillPart>;

/**
 * MemoryKill says that processes of the Sandbox were killed for memory. The guest agent sends a kill of its
 * guard before it ends the processes, so that kill comes before their Exit. While no connection is open, the
 * guest agent keeps a bounded list of kills, and it sends them after the next Hello.
 *
 * @generated from message jr2.guest.v1.MemoryKill
 */
export declare type MemoryKill = Message<"jr2.guest.v1.MemoryKill"> & {
  /**
   * The memory limit of the container, in bytes: 1 to 1 PiB.
   *
   * @generated from field: uint64 limit_bytes = 1;
   */
  limitBytes: bigint;

  /**
   * How long the kill waited in the guest agent, in milliseconds. 0: it was sent at once.
   *
   * @generated from field: uint64 age_ms = 2;
   */
  ageMs: bigint;

  /**
   * How many older kills the guest agent dropped since its last event. 0: none.
   *
   * @generated from field: uint32 dropped = 3;
   */
  dropped: number;

  /**
   * Who killed.
   *
   * @generated from oneof jr2.guest.v1.MemoryKill.by
   */
  by: {
    /**
     * The guest agent's memory guard.
     *
     * @generated from field: jr2.guest.v1.GuardKill guard = 4;
     */
    value: GuardKill;
    case: "guard";
  } | {
    /**
     * The kernel: a kill that the guard did not prevent.
     *
     * @generated from field: jr2.guest.v1.KernelKill kernel = 5;
     */
    value: KernelKill;
    case: "kernel";
  } | { case: undefined; value?: undefined };
};

/**
 * Describes the message jr2.guest.v1.MemoryKill.
 * Use `create(MemoryKillSchema)` to create a new message.
 */
export declare const MemoryKillSchema: GenMessage<MemoryKill>;

/**
 * GuardKill is a kill of the memory guard.
 *
 * @generated from message jr2.guest.v1.GuardKill
 */
export declare type GuardKill = Message<"jr2.guest.v1.GuardKill"> & {
  /**
   * The memory use that the guard acted on, in bytes: 1 to 1 PiB.
   *
   * @generated from field: uint64 peak_bytes = 1;
   */
  peakBytes: bigint;

  /**
   * The killed processes that held the most memory, the largest first: at most 5. Empty: the guard could
   * read none. A peer that finds a wrong value here drops the list and keeps the kill, because no name of a
   * process may hide a kill.
   *
   * @generated from field: repeated jr2.guest.v1.KilledProcess top = 2;
   */
  top: KilledProcess[];
};

/**
 * Describes the message jr2.guest.v1.GuardKill.
 * Use `create(GuardKillSchema)` to create a new message.
 */
export declare const GuardKillSchema: GenMessage<GuardKill>;

/**
 * KilledProcess is one process that the memory guard killed.
 *
 * @generated from message jr2.guest.v1.KilledProcess
 */
export declare type KilledProcess = Message<"jr2.guest.v1.KilledProcess"> & {
  /**
   * The name of the process: at most 64 bytes, also as JSON text, because the Harness gives it to the Orchestrator
   * in JSON and bounds that answer (ADR-0062). Workspace code chooses it.
   *
   * @generated from field: string name = 1;
   */
  name: string;

  /**
   * The memory that it held, in bytes: at most 1 PiB.
   *
   * @generated from field: uint64 bytes = 2;
   */
  bytes: bigint;
};

/**
 * Describes the message jr2.guest.v1.KilledProcess.
 * Use `create(KilledProcessSchema)` to create a new message.
 */
export declare const KilledProcessSchema: GenMessage<KilledProcess>;

/**
 * KernelKill is a kill of the kernel. The kernel's count names no process.
 *
 * @generated from message jr2.guest.v1.KernelKill
 */
export declare type KernelKill = Message<"jr2.guest.v1.KernelKill"> & {
  /**
   * How many processes were killed: 1 to 999.
   *
   * @generated from field: uint32 processes = 1;
   */
  processes: number;

  /**
   * Which limit was passed.
   *
   * @generated from field: jr2.guest.v1.KillCause cause = 2;
   */
  cause: KillCause;
};

/**
 * Describes the message jr2.guest.v1.KernelKill.
 * Use `create(KernelKillSchema)` to create a new message.
 */
export declare const KernelKillSchema: GenMessage<KernelKill>;

/**
 * MemoryPeak is the largest memory use that the guard read since its start. It comes once after each Hello,
 * when the guard has read one, and then as the peak goes up, at most once a second. It never goes down. A
 * peer drops a MemoryPeak with a value outside its bounds, and the connection goes on.
 *
 * @generated from message jr2.guest.v1.MemoryPeak
 */
export declare type MemoryPeak = Message<"jr2.guest.v1.MemoryPeak"> & {
  /**
   * The peak in bytes: 1 to 1 PiB.
   *
   * @generated from field: uint64 peak_bytes = 1;
   */
  peakBytes: bigint;

  /**
   * The memory limit of the container in bytes. 0: the guard could not read it.
   *
   * @generated from field: uint64 limit_bytes = 2;
   */
  limitBytes: bigint;
};

/**
 * Describes the message jr2.guest.v1.MemoryPeak.
 * Use `create(MemoryPeakSchema)` to create a new message.
 */
export declare const MemoryPeakSchema: GenMessage<MemoryPeak>;

/**
 * AtEnd is what becomes of a spawn's process group when the connection ends.
 *
 * @generated from enum jr2.guest.v1.AtEnd
 */
export enum AtEnd {
  /**
   * Refused.
   *
   * @generated from enum value: AT_END_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * It runs on.
   *
   * @generated from enum value: AT_END_RUN_ON = 1;
   */
  RUN_ON = 1,

  /**
   * The guest agent kills it with SIGKILL, and waits until its process is reaped, at most 10 seconds,
   * before it dials again: no program of a step of the Harness runs beside the next step (ADR-0075).
   *
   * @generated from enum value: AT_END_KILL = 2;
   */
  KILL = 2,
}

/**
 * Describes the enum jr2.guest.v1.AtEnd.
 */
export declare const AtEndSchema: GenEnum<AtEnd>;

/**
 * OutputStream is one of the two outputs of a process.
 *
 * @generated from enum jr2.guest.v1.OutputStream
 */
export enum OutputStream {
  /**
   * Refused.
   *
   * @generated from enum value: OUTPUT_STREAM_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * Its stdout.
   *
   * @generated from enum value: OUTPUT_STREAM_STDOUT = 1;
   */
  STDOUT = 1,

  /**
   * Its stderr.
   *
   * @generated from enum value: OUTPUT_STREAM_STDERR = 2;
   */
  STDERR = 2,
}

/**
 * Describes the enum jr2.guest.v1.OutputStream.
 */
export declare const OutputStreamSchema: GenEnum<OutputStream>;

/**
 * StatKind is what a path is, with its links resolved, so it is never a link. Its numbers are those of FileKind.
 *
 * @generated from enum jr2.guest.v1.StatKind
 */
export enum StatKind {
  /**
   * Refused.
   *
   * @generated from enum value: STAT_KIND_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * A regular file.
   *
   * @generated from enum value: STAT_KIND_FILE = 1;
   */
  FILE = 1,

  /**
   * A folder.
   *
   * @generated from enum value: STAT_KIND_DIRECTORY = 2;
   */
  DIRECTORY = 2,

  /**
   * A FIFO, a socket or a device.
   *
   * @generated from enum value: STAT_KIND_OTHER = 4;
   */
  OTHER = 4,
}

/**
 * Describes the enum jr2.guest.v1.StatKind.
 */
export declare const StatKindSchema: GenEnum<StatKind>;

/**
 * FileKind is what a path is, with no link followed.
 *
 * @generated from enum jr2.guest.v1.FileKind
 */
export enum FileKind {
  /**
   * Refused.
   *
   * @generated from enum value: FILE_KIND_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * A regular file.
   *
   * @generated from enum value: FILE_KIND_FILE = 1;
   */
  FILE = 1,

  /**
   * A folder.
   *
   * @generated from enum value: FILE_KIND_DIRECTORY = 2;
   */
  DIRECTORY = 2,

  /**
   * A symbolic link.
   *
   * @generated from enum value: FILE_KIND_LINK = 3;
   */
  LINK = 3,

  /**
   * A FIFO, a socket or a device.
   *
   * @generated from enum value: FILE_KIND_OTHER = 4;
   */
  OTHER = 4,
}

/**
 * Describes the enum jr2.guest.v1.FileKind.
 */
export declare const FileKindSchema: GenEnum<FileKind>;

/**
 * IfThere is what a Rename does when its new name is there. It is not a boolean, because one of the two
 * loses a file, and the request must say which.
 *
 * @generated from enum jr2.guest.v1.IfThere
 */
export enum IfThere {
  /**
   * Refused.
   *
   * @generated from enum value: IF_THERE_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * Nothing moves, and the answer is EEXIST.
   *
   * @generated from enum value: IF_THERE_FAIL = 1;
   */
  FAIL = 1,

  /**
   * The old file, link or empty folder at `to` is replaced.
   *
   * @generated from enum value: IF_THERE_REPLACE = 2;
   */
  REPLACE = 2,
}

/**
 * Describes the enum jr2.guest.v1.IfThere.
 */
export declare const IfThereSchema: GenEnum<IfThere>;

/**
 * Removed is what a Remove left.
 *
 * @generated from enum jr2.guest.v1.Removed
 */
export enum Removed {
  /**
   * Refused.
   *
   * @generated from enum value: REMOVED_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * Nothing: the name is gone.
   *
   * @generated from enum value: REMOVED_ALL = 1;
   */
  ALL = 1,

  /**
   * It took its `max` of names, and names are left: the peer sends the Remove again.
   *
   * @generated from enum value: REMOVED_PART = 2;
   */
  PART = 2,
}

/**
 * Describes the enum jr2.guest.v1.Removed.
 */
export declare const RemovedSchema: GenEnum<Removed>;

/**
 * KillCause is which memory limit the kernel enforced.
 *
 * @generated from enum jr2.guest.v1.KillCause
 */
export enum KillCause {
  /**
   * Refused.
   *
   * @generated from enum value: KILL_CAUSE_UNSPECIFIED = 0;
   */
  UNSPECIFIED = 0,

  /**
   * The limit of the container.
   *
   * @generated from enum value: KILL_CAUSE_LIMIT = 1;
   */
  LIMIT = 1,

  /**
   * The memory of the whole Sandbox: its kernel had none left (ADR-0085).
   *
   * @generated from enum value: KILL_CAUSE_SANDBOX = 2;
   */
  SANDBOX = 2,

  /**
   * The guard could not tell.
   *
   * @generated from enum value: KILL_CAUSE_UNKNOWN = 3;
   */
  UNKNOWN = 3,
}

/**
 * Describes the enum jr2.guest.v1.KillCause.
 */
export declare const KillCauseSchema: GenEnum<KillCause>;

