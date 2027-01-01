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

import { enumDesc, fileDesc, messageDesc, tsEnum } from "@bufbuild/protobuf/codegenv2";
import { file_jr2_guest_v1_limit } from "./limit_pb.js";

/**
 * Describes the file jr2/guest/v1/guest.proto.
 */
export const file_jr2_guest_v1_guest = /*@__PURE__*/
  fileDesc("ChhqcjIvZ3Vlc3QvdjEvZ3Vlc3QucHJvdG8SDGpyMi5ndWVzdC52MSL5BwoHVG9HdWVzdBIaCgRjYWxsGAEgASgNQgzCuhgICAEQ/////w8SJAoFc3Bhd24YAiABKAsyEy5qcjIuZ3Vlc3QudjEuU3Bhd25IABIkCgVzdGRpbhgDIAEoCzITLmpyMi5ndWVzdC52MS5TdGRpbkgAEisKCXN0ZGluX2VuZBgEIAEoCzIWLmpyMi5ndWVzdC52MS5TdGRpbkVuZEgAEiYKBnNpZ25hbBgFIAEoCzIULmpyMi5ndWVzdC52MS5TaWduYWxIABIkCgVwYXVzZRgGIAEoCzITLmpyMi5ndWVzdC52MS5QYXVzZUgAEiYKBnJlc3VtZRgHIAEoCzIULmpyMi5ndWVzdC52MS5SZXN1bWVIABIiCgRyZWFkGAggASgLMhIuanIyLmd1ZXN0LnYxLlJlYWRIABIkCgV3cml0ZRgJIAEoCzITLmpyMi5ndWVzdC52MS5Xcml0ZUgAEiIKBHN0YXQYCiABKAsyEi5qcjIuZ3Vlc3QudjEuU3RhdEgAEiQKBWxzdGF0GAsgASgLMhMuanIyLmd1ZXN0LnYxLkxzdGF0SAASKAoHcmVhZGRpchgMIAEoCzIVLmpyMi5ndWVzdC52MS5SZWFkZGlySAASJgoGdW5saW5rGA0gASgLMhQuanIyLmd1ZXN0LnYxLlVubGlua0gAEiAKA2VudhgOIAEoCzIRLmpyMi5ndWVzdC52MS5FbnZIABIvCgtzdHJlYW1fcmVhZBgPIAEoCzIYLmpyMi5ndWVzdC52MS5TdHJlYW1SZWFkSAASJgoGY3JlZGl0GBAgASgLMhQuanIyLmd1ZXN0LnYxLkNyZWRpdEgAEjEKDHN0cmVhbV93cml0ZRgRIAEoCzIZLmpyMi5ndWVzdC52MS5TdHJlYW1Xcml0ZUgAEiQKBWNodW5rGBIgASgLMhMuanIyLmd1ZXN0LnYxLkNodW5rSAASJAoFY2xvc2UYEyABKAsyEy5qcjIuZ3Vlc3QudjEuQ2xvc2VIABImCgZjYW5jZWwYFCABKAsyFC5qcjIuZ3Vlc3QudjEuQ2FuY2VsSAASJAoFbWtkaXIYFSABKAsyEy5qcjIuZ3Vlc3QudjEuTWtkaXJIABImCgZyZW5hbWUYFiABKAsyFC5qcjIuZ3Vlc3QudjEuUmVuYW1lSAASJgoGcmVtb3ZlGBcgASgLMhQuanIyLmd1ZXN0LnYxLlJlbW92ZUgAEi8KC2RlZmF1bHRfYWNsGBggASgLMhguanIyLmd1ZXN0LnYxLkRlZmF1bHRBY2xIABIrCglmaWxsX2ZpbGUYGSABKAsyFi5qcjIuZ3Vlc3QudjEuRmlsbEZpbGVIAEIHCgVmcmFtZSKuBwoJRnJvbUd1ZXN0EhoKBGNhbGwYASABKA1CDMK6GAgIABD/////DxIkCgVoZWxsbxgCIAEoCzITLmpyMi5ndWVzdC52MS5IZWxsb0gAEiQKBWVycm9yGAMgASgLMhMuanIyLmd1ZXN0LnYxLkVycm9ySAASIgoEZG9uZRgEIAEoCzISLmpyMi5ndWVzdC52MS5Eb25lSAASKAoHc3RhcnRlZBgFIAEoCzIVLmpyMi5ndWVzdC52MS5TdGFydGVkSAASJgoGb3V0cHV0GAYgASgLMhQuanIyLmd1ZXN0LnYxLk91dHB1dEgAEiIKBGV4aXQYByABKAsyEi5qcjIuZ3Vlc3QudjEuRXhpdEgAEi8KC3JlYWRfcmVzdWx0GAggASgLMhguanIyLmd1ZXN0LnYxLlJlYWRSZXN1bHRIABIvCgtzdGF0X3Jlc3VsdBgJIAEoCzIYLmpyMi5ndWVzdC52MS5TdGF0UmVzdWx0SAASMQoMbHN0YXRfcmVzdWx0GAogASgLMhkuanIyLmd1ZXN0LnYxLkxzdGF0UmVzdWx0SAASNQoOcmVhZGRpcl9yZXN1bHQYCyABKAsyGy5qcjIuZ3Vlc3QudjEuUmVhZGRpclJlc3VsdEgAEi0KCmVudl9yZXN1bHQYDCABKAsyFy5qcjIuZ3Vlc3QudjEuRW52UmVzdWx0SAASLwoLcmVhZF9vcGVuZWQYDSABKAsyGC5qcjIuZ3Vlc3QudjEuUmVhZE9wZW5lZEgAEiIKBHBhcnQYDiABKAsyEi5qcjIuZ3Vlc3QudjEuUGFydEgAEikKCHJlYWRfZW5kGA8gASgLMhUuanIyLmd1ZXN0LnYxLlJlYWRFbmRIABIxCgx3cml0ZV9vcGVuZWQYECABKAsyGS5qcjIuZ3Vlc3QudjEuV3JpdGVPcGVuZWRIABIkCgV3cm90ZRgRIAEoCzITLmpyMi5ndWVzdC52MS5Xcm90ZUgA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Lmd1ZXN0LnYxLktpbGxlZFByb2Nlc3NCBsK6GAIoBSJHCg1LaWxsZWRQcm9jZXNzEhYKBG5hbWUYASABKAlCCMK6GAQgQEBAEh4KBWJ5dGVzGAIgASgEQg/CuhgLCAAQgICAgICAgAIiUgoKS2VybmVsS2lsbBIcCglwcm9jZXNzZXMYASABKA1CCcK6GAUIARDnBxImCgVjYXVzZRgCIAEoDjIXLmpyMi5ndWVzdC52MS5LaWxsQ2F1c2UiVwoKTWVtb3J5UGVhaxIjCgpwZWFrX2J5dGVzGAEgASgEQg/CuhgLCAEQgICAgICAgAISJAoLbGltaXRfYnl0ZXMYAiABKARCD8K6GAsIABCAgICAgICAAipDCgVBdEVuZBIWChJBVF9FTkRfVU5TUEVDSUZJRUQQABIRCg1BVF9FTkRfUlVOX09OEAESDwoLQVRfRU5EX0tJTEwQAiphCgxPdXRwdXRTdHJlYW0SHQoZT1VUUFVUX1NUUkVBTV9VTlNQRUNJRklFRBAAEhgKFE9VVFBVVF9TVFJFQU1fU1RET1VUEAESGAoUT1VUUFVUX1NUUkVBTV9TVERFUlIQAiptCghTdGF0S2luZBIZChVTVEFUX0tJTkRfVU5TUEVDSUZJRUQQABISCg5TVEFUX0tJTkRfRklMRRABEhcKE1NUQVRfS0lORF9ESVJFQ1RPUlkQAhITCg9TVEFUX0tJTkRfT1RIRVIQBCIECAMQAyp7CghGaWxlS2luZBIZChVGSUxFX0tJTkRfVU5TUEVDSUZJRUQQABISCg5GSUxFX0tJTkRfRklMRRABEhcKE0ZJTEVfS0lORF9ESVJFQ1RPUlkQAhISCg5GSUxFX0tJTkRfTElOSxADEhMKD0ZJTEVfS0lORF9PVEhFUhAEKkwKB0lmVGhlcmUSGAoUSUZfVEhFUkVfVU5TUEVDSUZJRUQQABIRCg1JRl9USEVSRV9GQUlMEAESFAoQSUZfVEhFUkVfUkVQTEFDRRACKkUKB1JlbW92ZWQSFwoTUkVNT1ZFRF9VTlNQRUNJRklFRBAAEg8KC1JFTU9WRURfQUxMEAESEAoMUkVNT1ZFRF9QQVJUEAIqbQoJS2lsbENhdXNlEhoKFktJTExfQ0FVU0VfVU5TUEVDSUZJRUQQABIUChBLSUxMX0NBVVNFX0xJTUlUEAESFgoSS0lMTF9DQVVTRV9TQU5EQk9YEAISFgoSS0lMTF9DQVVTRV9VTktOT1dOEANCPVo7Z2l0aHViLmNvbS9zbmFwd2ljaC9qcjIvcGFja2FnZXMvY3VzdG9kaWFuL2ludGVybmFsL2d1ZXN0cGJiCGVkaXRpb25zcOgH", [file_jr2_guest_v1_limit]);

/**
 * Describes the message jr2.guest.v1.ToGuest.
 * Use `create(ToGuestSchema)` to create a new message.
 */
export const ToGuestSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 0);

/**
 * Describes the message jr2.guest.v1.FromGuest.
 * Use `create(FromGuestSchema)` to create a new message.
 */
export const FromGuestSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 1);

/**
 * Describes the message jr2.guest.v1.Hello.
 * Use `create(HelloSchema)` to create a new message.
 */
export const HelloSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 2);

/**
 * Describes the message jr2.guest.v1.Error.
 * Use `create(ErrorSchema)` to create a new message.
 */
export const ErrorSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 3);

/**
 * Describes the message jr2.guest.v1.Done.
 * Use `create(DoneSchema)` to create a new message.
 */
export const DoneSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 4);

/**
 * Describes the message jr2.guest.v1.Spawn.
 * Use `create(SpawnSchema)` to create a new message.
 */
export const SpawnSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 5);

/**
 * Describes the message jr2.guest.v1.Inherit.
 * Use `create(InheritSchema)` to create a new message.
 */
export const InheritSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 6);

/**
 * Describes the message jr2.guest.v1.SecretRef.
 * Use `create(SecretRefSchema)` to create a new message.
 */
export const SecretRefSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 7);

/**
 * Describes the message jr2.guest.v1.Stdin.
 * Use `create(StdinSchema)` to create a new message.
 */
export const StdinSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 8);

/**
 * Describes the message jr2.guest.v1.StdinEnd.
 * Use `create(StdinEndSchema)` to create a new message.
 */
export const StdinEndSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 9);

/**
 * Describes the message jr2.guest.v1.Signal.
 * Use `create(SignalSchema)` to create a new message.
 */
export const SignalSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 10);

/**
 * Describes the message jr2.guest.v1.Pause.
 * Use `create(PauseSchema)` to create a new message.
 */
export const PauseSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 11);

/**
 * Describes the message jr2.guest.v1.Resume.
 * Use `create(ResumeSchema)` to create a new message.
 */
export const ResumeSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 12);

/**
 * Describes the message jr2.guest.v1.Started.
 * Use `create(StartedSchema)` to create a new message.
 */
export const StartedSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 13);

/**
 * Describes the message jr2.guest.v1.Output.
 * Use `create(OutputSchema)` to create a new message.
 */
export const OutputSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 14);

/**
 * Describes the message jr2.guest.v1.Exit.
 * Use `create(ExitSchema)` to create a new message.
 */
export const ExitSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 15);

/**
 * Describes the message jr2.guest.v1.ExitUnknown.
 * Use `create(ExitUnknownSchema)` to create a new message.
 */
export const ExitUnknownSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 16);

/**
 * Describes the message jr2.guest.v1.Read.
 * Use `create(ReadSchema)` to create a new message.
 */
export const ReadSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 17);

/**
 * Describes the message jr2.guest.v1.ReadResult.
 * Use `create(ReadResultSchema)` to create a new message.
 */
export const ReadResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 18);

/**
 * Describes the message jr2.guest.v1.Write.
 * Use `create(WriteSchema)` to create a new message.
 */
export const WriteSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 19);

/**
 * Describes the message jr2.guest.v1.Stat.
 * Use `create(StatSchema)` to create a new message.
 */
export const StatSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 20);

/**
 * Describes the message jr2.guest.v1.StatResult.
 * Use `create(StatResultSchema)` to create a new message.
 */
export const StatResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 21);

/**
 * Describes the message jr2.guest.v1.Lstat.
 * Use `create(LstatSchema)` to create a new message.
 */
export const LstatSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 22);

/**
 * Describes the message jr2.guest.v1.LstatResult.
 * Use `create(LstatResultSchema)` to create a new message.
 */
export const LstatResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 23);

/**
 * Describes the message jr2.guest.v1.Readdir.
 * Use `create(ReaddirSchema)` to create a new message.
 */
export const ReaddirSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 24);

/**
 * Describes the message jr2.guest.v1.ReaddirResult.
 * Use `create(ReaddirResultSchema)` to create a new message.
 */
export const ReaddirResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 25);

/**
 * Describes the message jr2.guest.v1.Unlink.
 * Use `create(UnlinkSchema)` to create a new message.
 */
export const UnlinkSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 26);

/**
 * Describes the message jr2.guest.v1.Env.
 * Use `create(EnvSchema)` to create a new message.
 */
export const EnvSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 27);

/**
 * Describes the message jr2.guest.v1.EnvResult.
 * Use `create(EnvResultSchema)` to create a new message.
 */
export const EnvResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 28);

/**
 * Describes the message jr2.guest.v1.StreamRead.
 * Use `create(StreamReadSchema)` to create a new message.
 */
export const StreamReadSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 29);

/**
 * Describes the message jr2.guest.v1.Credit.
 * Use `create(CreditSchema)` to create a new message.
 */
export const CreditSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 30);

/**
 * Describes the message jr2.guest.v1.ReadOpened.
 * Use `create(ReadOpenedSchema)` to create a new message.
 */
export const ReadOpenedSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 31);

/**
 * Describes the message jr2.guest.v1.Part.
 * Use `create(PartSchema)` to create a new message.
 */
export const PartSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 32);

/**
 * Describes the message jr2.guest.v1.ReadEnd.
 * Use `create(ReadEndSchema)` to create a new message.
 */
export const ReadEndSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 33);

/**
 * Describes the message jr2.guest.v1.StreamWrite.
 * Use `create(StreamWriteSchema)` to create a new message.
 */
export const StreamWriteSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 34);

/**
 * Describes the message jr2.guest.v1.Chunk.
 * Use `create(ChunkSchema)` to create a new message.
 */
export const ChunkSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 35);

/**
 * Describes the message jr2.guest.v1.Close.
 * Use `create(CloseSchema)` to create a new message.
 */
export const CloseSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 36);

/**
 * Describes the message jr2.guest.v1.Cancel.
 * Use `create(CancelSchema)` to create a new message.
 */
export const CancelSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 37);

/**
 * Describes the message jr2.guest.v1.WriteOpened.
 * Use `create(WriteOpenedSchema)` to create a new message.
 */
export const WriteOpenedSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 38);

/**
 * Describes the message jr2.guest.v1.Wrote.
 * Use `create(WroteSchema)` to create a new message.
 */
export const WroteSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 39);

/**
 * Describes the message jr2.guest.v1.WriteEnd.
 * Use `create(WriteEndSchema)` to create a new message.
 */
export const WriteEndSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 40);

/**
 * Describes the message jr2.guest.v1.Mkdir.
 * Use `create(MkdirSchema)` to create a new message.
 */
export const MkdirSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 41);

/**
 * Describes the message jr2.guest.v1.Rename.
 * Use `create(RenameSchema)` to create a new message.
 */
export const RenameSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 42);

/**
 * Describes the message jr2.guest.v1.Remove.
 * Use `create(RemoveSchema)` to create a new message.
 */
export const RemoveSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 43);

/**
 * Describes the message jr2.guest.v1.RemoveResult.
 * Use `create(RemoveResultSchema)` to create a new message.
 */
export const RemoveResultSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 44);

/**
 * Describes the message jr2.guest.v1.DefaultAcl.
 * Use `create(DefaultAclSchema)` to create a new message.
 */
export const DefaultAclSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 45);

/**
 * Describes the message jr2.guest.v1.FillFile.
 * Use `create(FillFileSchema)` to create a new message.
 */
export const FillFileSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 46);

/**
 * Describes the message jr2.guest.v1.FillPart.
 * Use `create(FillPartSchema)` to create a new message.
 */
export const FillPartSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 47);

/**
 * Describes the message jr2.guest.v1.MemoryKill.
 * Use `create(MemoryKillSchema)` to create a new message.
 */
export const MemoryKillSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 48);

/**
 * Describes the message jr2.guest.v1.GuardKill.
 * Use `create(GuardKillSchema)` to create a new message.
 */
export const GuardKillSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 49);

/**
 * Describes the message jr2.guest.v1.KilledProcess.
 * Use `create(KilledProcessSchema)` to create a new message.
 */
export const KilledProcessSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 50);

/**
 * Describes the message jr2.guest.v1.KernelKill.
 * Use `create(KernelKillSchema)` to create a new message.
 */
export const KernelKillSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 51);

/**
 * Describes the message jr2.guest.v1.MemoryPeak.
 * Use `create(MemoryPeakSchema)` to create a new message.
 */
export const MemoryPeakSchema = /*@__PURE__*/
  messageDesc(file_jr2_guest_v1_guest, 52);

/**
 * Describes the enum jr2.guest.v1.AtEnd.
 */
export const AtEndSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 0);

/**
 * AtEnd is what becomes of a spawn's process group when the connection ends.
 *
 * @generated from enum jr2.guest.v1.AtEnd
 */
export const AtEnd = /*@__PURE__*/
  tsEnum(AtEndSchema);

/**
 * Describes the enum jr2.guest.v1.OutputStream.
 */
export const OutputStreamSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 1);

/**
 * OutputStream is one of the two outputs of a process.
 *
 * @generated from enum jr2.guest.v1.OutputStream
 */
export const OutputStream = /*@__PURE__*/
  tsEnum(OutputStreamSchema);

/**
 * Describes the enum jr2.guest.v1.StatKind.
 */
export const StatKindSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 2);

/**
 * StatKind is what a path is, with its links resolved, so it is never a link. Its numbers are those of FileKind.
 *
 * @generated from enum jr2.guest.v1.StatKind
 */
export const StatKind = /*@__PURE__*/
  tsEnum(StatKindSchema);

/**
 * Describes the enum jr2.guest.v1.FileKind.
 */
export const FileKindSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 3);

/**
 * FileKind is what a path is, with no link followed.
 *
 * @generated from enum jr2.guest.v1.FileKind
 */
export const FileKind = /*@__PURE__*/
  tsEnum(FileKindSchema);

/**
 * Describes the enum jr2.guest.v1.IfThere.
 */
export const IfThereSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 4);

/**
 * IfThere is what a Rename does when its new name is there. It is not a boolean, because one of the two
 * loses a file, and the request must say which.
 *
 * @generated from enum jr2.guest.v1.IfThere
 */
export const IfThere = /*@__PURE__*/
  tsEnum(IfThereSchema);

/**
 * Describes the enum jr2.guest.v1.Removed.
 */
export const RemovedSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 5);

/**
 * Removed is what a Remove left.
 *
 * @generated from enum jr2.guest.v1.Removed
 */
export const Removed = /*@__PURE__*/
  tsEnum(RemovedSchema);

/**
 * Describes the enum jr2.guest.v1.KillCause.
 */
export const KillCauseSchema = /*@__PURE__*/
  enumDesc(file_jr2_guest_v1_guest, 6);

/**
 * KillCause is which memory limit the kernel enforced.
 *
 * @generated from enum jr2.guest.v1.KillCause
 */
export const KillCause = /*@__PURE__*/
  tsEnum(KillCauseSchema);

