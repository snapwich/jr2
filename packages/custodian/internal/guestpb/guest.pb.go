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

// Code generated by protoc-gen-go. DO NOT EDIT.
// versions:
// 	protoc-gen-go v1.36.12
// 	protoc        (unknown)
// source: jr2/guest/v1/guest.proto

package guestpb

import (
	protoreflect "google.golang.org/protobuf/reflect/protoreflect"
	protoimpl "google.golang.org/protobuf/runtime/protoimpl"
	reflect "reflect"
	sync "sync"
	unsafe "unsafe"
)

const (
	// Verify that this generated code is sufficiently up-to-date.
	_ = protoimpl.EnforceVersion(20 - protoimpl.MinVersion)
	// Verify that runtime/protoimpl is sufficiently up-to-date.
	_ = protoimpl.EnforceVersion(protoimpl.MaxVersion - 20)
)

// AtEnd is what becomes of a spawn's process group when the connection ends.
type AtEnd int32

const (
	// Refused.
	AtEnd_AT_END_UNSPECIFIED AtEnd = 0
	// It runs on.
	AtEnd_AT_END_RUN_ON AtEnd = 1
	// The guest agent kills it with SIGKILL, and waits until its process is reaped, at most 10 seconds,
	// before it dials again: no program of a step of the Harness runs beside the next step (ADR-0075).
	AtEnd_AT_END_KILL AtEnd = 2
)

// Enum value maps for AtEnd.
var (
	AtEnd_name = map[int32]string{
		0: "AT_END_UNSPECIFIED",
		1: "AT_END_RUN_ON",
		2: "AT_END_KILL",
	}
	AtEnd_value = map[string]int32{
		"AT_END_UNSPECIFIED": 0,
		"AT_END_RUN_ON":      1,
		"AT_END_KILL":        2,
	}
)

func (x AtEnd) Enum() *AtEnd {
	p := new(AtEnd)
	*p = x
	return p
}

func (x AtEnd) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (AtEnd) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[0].Descriptor()
}

func (AtEnd) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[0]
}

func (x AtEnd) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use AtEnd.Descriptor instead.
func (AtEnd) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{0}
}

// OutputStream is one of the two outputs of a process.
type OutputStream int32

const (
	// Refused.
	OutputStream_OUTPUT_STREAM_UNSPECIFIED OutputStream = 0
	// Its stdout.
	OutputStream_OUTPUT_STREAM_STDOUT OutputStream = 1
	// Its stderr.
	OutputStream_OUTPUT_STREAM_STDERR OutputStream = 2
)

// Enum value maps for OutputStream.
var (
	OutputStream_name = map[int32]string{
		0: "OUTPUT_STREAM_UNSPECIFIED",
		1: "OUTPUT_STREAM_STDOUT",
		2: "OUTPUT_STREAM_STDERR",
	}
	OutputStream_value = map[string]int32{
		"OUTPUT_STREAM_UNSPECIFIED": 0,
		"OUTPUT_STREAM_STDOUT":      1,
		"OUTPUT_STREAM_STDERR":      2,
	}
)

func (x OutputStream) Enum() *OutputStream {
	p := new(OutputStream)
	*p = x
	return p
}

func (x OutputStream) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (OutputStream) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[1].Descriptor()
}

func (OutputStream) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[1]
}

func (x OutputStream) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use OutputStream.Descriptor instead.
func (OutputStream) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{1}
}

// StatKind is what a path is, with its links resolved, so it is never a link. Its numbers are those of FileKind.
type StatKind int32

const (
	// Refused.
	StatKind_STAT_KIND_UNSPECIFIED StatKind = 0
	// A regular file.
	StatKind_STAT_KIND_FILE StatKind = 1
	// A folder.
	StatKind_STAT_KIND_DIRECTORY StatKind = 2
	// A FIFO, a socket or a device.
	StatKind_STAT_KIND_OTHER StatKind = 4
)

// Enum value maps for StatKind.
var (
	StatKind_name = map[int32]string{
		0: "STAT_KIND_UNSPECIFIED",
		1: "STAT_KIND_FILE",
		2: "STAT_KIND_DIRECTORY",
		4: "STAT_KIND_OTHER",
	}
	StatKind_value = map[string]int32{
		"STAT_KIND_UNSPECIFIED": 0,
		"STAT_KIND_FILE":        1,
		"STAT_KIND_DIRECTORY":   2,
		"STAT_KIND_OTHER":       4,
	}
)

func (x StatKind) Enum() *StatKind {
	p := new(StatKind)
	*p = x
	return p
}

func (x StatKind) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (StatKind) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[2].Descriptor()
}

func (StatKind) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[2]
}

func (x StatKind) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use StatKind.Descriptor instead.
func (StatKind) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{2}
}

// FileKind is what a path is, with no link followed.
type FileKind int32

const (
	// Refused.
	FileKind_FILE_KIND_UNSPECIFIED FileKind = 0
	// A regular file.
	FileKind_FILE_KIND_FILE FileKind = 1
	// A folder.
	FileKind_FILE_KIND_DIRECTORY FileKind = 2
	// A symbolic link.
	FileKind_FILE_KIND_LINK FileKind = 3
	// A FIFO, a socket or a device.
	FileKind_FILE_KIND_OTHER FileKind = 4
)

// Enum value maps for FileKind.
var (
	FileKind_name = map[int32]string{
		0: "FILE_KIND_UNSPECIFIED",
		1: "FILE_KIND_FILE",
		2: "FILE_KIND_DIRECTORY",
		3: "FILE_KIND_LINK",
		4: "FILE_KIND_OTHER",
	}
	FileKind_value = map[string]int32{
		"FILE_KIND_UNSPECIFIED": 0,
		"FILE_KIND_FILE":        1,
		"FILE_KIND_DIRECTORY":   2,
		"FILE_KIND_LINK":        3,
		"FILE_KIND_OTHER":       4,
	}
)

func (x FileKind) Enum() *FileKind {
	p := new(FileKind)
	*p = x
	return p
}

func (x FileKind) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (FileKind) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[3].Descriptor()
}

func (FileKind) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[3]
}

func (x FileKind) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use FileKind.Descriptor instead.
func (FileKind) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{3}
}

// IfThere is what a Rename does when its new name is there. It is not a boolean, because one of the two
// loses a file, and the request must say which.
type IfThere int32

const (
	// Refused.
	IfThere_IF_THERE_UNSPECIFIED IfThere = 0
	// Nothing moves, and the answer is EEXIST.
	IfThere_IF_THERE_FAIL IfThere = 1
	// The old file, link or empty folder at `to` is replaced.
	IfThere_IF_THERE_REPLACE IfThere = 2
)

// Enum value maps for IfThere.
var (
	IfThere_name = map[int32]string{
		0: "IF_THERE_UNSPECIFIED",
		1: "IF_THERE_FAIL",
		2: "IF_THERE_REPLACE",
	}
	IfThere_value = map[string]int32{
		"IF_THERE_UNSPECIFIED": 0,
		"IF_THERE_FAIL":        1,
		"IF_THERE_REPLACE":     2,
	}
)

func (x IfThere) Enum() *IfThere {
	p := new(IfThere)
	*p = x
	return p
}

func (x IfThere) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (IfThere) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[4].Descriptor()
}

func (IfThere) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[4]
}

func (x IfThere) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use IfThere.Descriptor instead.
func (IfThere) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{4}
}

// Removed is what a Remove left.
type Removed int32

const (
	// Refused.
	Removed_REMOVED_UNSPECIFIED Removed = 0
	// Nothing: the name is gone.
	Removed_REMOVED_ALL Removed = 1
	// It took its `max` of names, and names are left: the peer sends the Remove again.
	Removed_REMOVED_PART Removed = 2
)

// Enum value maps for Removed.
var (
	Removed_name = map[int32]string{
		0: "REMOVED_UNSPECIFIED",
		1: "REMOVED_ALL",
		2: "REMOVED_PART",
	}
	Removed_value = map[string]int32{
		"REMOVED_UNSPECIFIED": 0,
		"REMOVED_ALL":         1,
		"REMOVED_PART":        2,
	}
)

func (x Removed) Enum() *Removed {
	p := new(Removed)
	*p = x
	return p
}

func (x Removed) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (Removed) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[5].Descriptor()
}

func (Removed) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[5]
}

func (x Removed) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use Removed.Descriptor instead.
func (Removed) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{5}
}

// KillCause is which memory limit the kernel enforced.
type KillCause int32

const (
	// Refused.
	KillCause_KILL_CAUSE_UNSPECIFIED KillCause = 0
	// The limit of the container.
	KillCause_KILL_CAUSE_LIMIT KillCause = 1
	// The memory of the whole Sandbox: its kernel had none left (ADR-0085).
	KillCause_KILL_CAUSE_SANDBOX KillCause = 2
	// The guard could not tell.
	KillCause_KILL_CAUSE_UNKNOWN KillCause = 3
)

// Enum value maps for KillCause.
var (
	KillCause_name = map[int32]string{
		0: "KILL_CAUSE_UNSPECIFIED",
		1: "KILL_CAUSE_LIMIT",
		2: "KILL_CAUSE_SANDBOX",
		3: "KILL_CAUSE_UNKNOWN",
	}
	KillCause_value = map[string]int32{
		"KILL_CAUSE_UNSPECIFIED": 0,
		"KILL_CAUSE_LIMIT":       1,
		"KILL_CAUSE_SANDBOX":     2,
		"KILL_CAUSE_UNKNOWN":     3,
	}
)

func (x KillCause) Enum() *KillCause {
	p := new(KillCause)
	*p = x
	return p
}

func (x KillCause) String() string {
	return protoimpl.X.EnumStringOf(x.Descriptor(), protoreflect.EnumNumber(x))
}

func (KillCause) Descriptor() protoreflect.EnumDescriptor {
	return file_jr2_guest_v1_guest_proto_enumTypes[6].Descriptor()
}

func (KillCause) Type() protoreflect.EnumType {
	return &file_jr2_guest_v1_guest_proto_enumTypes[6]
}

func (x KillCause) Number() protoreflect.EnumNumber {
	return protoreflect.EnumNumber(x)
}

// Deprecated: Use KillCause.Descriptor instead.
func (KillCause) EnumDescriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{6}
}

// ToGuest is one frame from the Harness or the Effector to the guest agent.
type ToGuest struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The number of the call that this frame opens or belongs to.
	Call *uint32 `protobuf:"varint,1,opt,name=call" json:"call,omitempty"`
	// What the frame says.
	//
	// Types that are valid to be assigned to Frame:
	//
	//	*ToGuest_Spawn
	//	*ToGuest_Stdin
	//	*ToGuest_StdinEnd
	//	*ToGuest_Signal
	//	*ToGuest_Pause
	//	*ToGuest_Resume
	//	*ToGuest_Read
	//	*ToGuest_Write
	//	*ToGuest_Stat
	//	*ToGuest_Lstat
	//	*ToGuest_Readdir
	//	*ToGuest_Unlink
	//	*ToGuest_Env
	//	*ToGuest_StreamRead
	//	*ToGuest_Credit
	//	*ToGuest_StreamWrite
	//	*ToGuest_Chunk
	//	*ToGuest_Close
	//	*ToGuest_Cancel
	//	*ToGuest_Mkdir
	//	*ToGuest_Rename
	//	*ToGuest_Remove
	//	*ToGuest_DefaultAcl
	//	*ToGuest_FillFile
	Frame         isToGuest_Frame `protobuf_oneof:"frame"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ToGuest) Reset() {
	*x = ToGuest{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[0]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ToGuest) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ToGuest) ProtoMessage() {}

func (x *ToGuest) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[0]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ToGuest.ProtoReflect.Descriptor instead.
func (*ToGuest) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{0}
}

func (x *ToGuest) GetCall() uint32 {
	if x != nil && x.Call != nil {
		return *x.Call
	}
	return 0
}

func (x *ToGuest) GetFrame() isToGuest_Frame {
	if x != nil {
		return x.Frame
	}
	return nil
}

func (x *ToGuest) GetSpawn() *Spawn {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Spawn); ok {
			return x.Spawn
		}
	}
	return nil
}

func (x *ToGuest) GetStdin() *Stdin {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Stdin); ok {
			return x.Stdin
		}
	}
	return nil
}

func (x *ToGuest) GetStdinEnd() *StdinEnd {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_StdinEnd); ok {
			return x.StdinEnd
		}
	}
	return nil
}

func (x *ToGuest) GetSignal() *Signal {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Signal); ok {
			return x.Signal
		}
	}
	return nil
}

func (x *ToGuest) GetPause() *Pause {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Pause); ok {
			return x.Pause
		}
	}
	return nil
}

func (x *ToGuest) GetResume() *Resume {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Resume); ok {
			return x.Resume
		}
	}
	return nil
}

func (x *ToGuest) GetRead() *Read {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Read); ok {
			return x.Read
		}
	}
	return nil
}

func (x *ToGuest) GetWrite() *Write {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Write); ok {
			return x.Write
		}
	}
	return nil
}

func (x *ToGuest) GetStat() *Stat {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Stat); ok {
			return x.Stat
		}
	}
	return nil
}

func (x *ToGuest) GetLstat() *Lstat {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Lstat); ok {
			return x.Lstat
		}
	}
	return nil
}

func (x *ToGuest) GetReaddir() *Readdir {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Readdir); ok {
			return x.Readdir
		}
	}
	return nil
}

func (x *ToGuest) GetUnlink() *Unlink {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Unlink); ok {
			return x.Unlink
		}
	}
	return nil
}

func (x *ToGuest) GetEnv() *Env {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Env); ok {
			return x.Env
		}
	}
	return nil
}

func (x *ToGuest) GetStreamRead() *StreamRead {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_StreamRead); ok {
			return x.StreamRead
		}
	}
	return nil
}

func (x *ToGuest) GetCredit() *Credit {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Credit); ok {
			return x.Credit
		}
	}
	return nil
}

func (x *ToGuest) GetStreamWrite() *StreamWrite {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_StreamWrite); ok {
			return x.StreamWrite
		}
	}
	return nil
}

func (x *ToGuest) GetChunk() *Chunk {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Chunk); ok {
			return x.Chunk
		}
	}
	return nil
}

func (x *ToGuest) GetClose() *Close {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Close); ok {
			return x.Close
		}
	}
	return nil
}

func (x *ToGuest) GetCancel() *Cancel {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Cancel); ok {
			return x.Cancel
		}
	}
	return nil
}

func (x *ToGuest) GetMkdir() *Mkdir {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Mkdir); ok {
			return x.Mkdir
		}
	}
	return nil
}

func (x *ToGuest) GetRename() *Rename {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Rename); ok {
			return x.Rename
		}
	}
	return nil
}

func (x *ToGuest) GetRemove() *Remove {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_Remove); ok {
			return x.Remove
		}
	}
	return nil
}

func (x *ToGuest) GetDefaultAcl() *DefaultAcl {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_DefaultAcl); ok {
			return x.DefaultAcl
		}
	}
	return nil
}

func (x *ToGuest) GetFillFile() *FillFile {
	if x != nil {
		if x, ok := x.Frame.(*ToGuest_FillFile); ok {
			return x.FillFile
		}
	}
	return nil
}

type isToGuest_Frame interface {
	isToGuest_Frame()
}

type ToGuest_Spawn struct {
	// Opens a call: start a process.
	Spawn *Spawn `protobuf:"bytes,2,opt,name=spawn,oneof"`
}

type ToGuest_Stdin struct {
	// Of a Spawn: bytes for its stdin.
	Stdin *Stdin `protobuf:"bytes,3,opt,name=stdin,oneof"`
}

type ToGuest_StdinEnd struct {
	// Of a Spawn: its stdin has no more bytes.
	StdinEnd *StdinEnd `protobuf:"bytes,4,opt,name=stdin_end,json=stdinEnd,oneof"`
}

type ToGuest_Signal struct {
	// Of a Spawn: a signal to its process group.
	Signal *Signal `protobuf:"bytes,5,opt,name=signal,oneof"`
}

type ToGuest_Pause struct {
	// Of a Spawn: stop the reads of its output.
	Pause *Pause `protobuf:"bytes,6,opt,name=pause,oneof"`
}

type ToGuest_Resume struct {
	// Of a Spawn: start the reads of its output again.
	Resume *Resume `protobuf:"bytes,7,opt,name=resume,oneof"`
}

type ToGuest_Read struct {
	// Opens a call: read one whole file.
	Read *Read `protobuf:"bytes,8,opt,name=read,oneof"`
}

type ToGuest_Write struct {
	// Opens a call: write one whole file.
	Write *Write `protobuf:"bytes,9,opt,name=write,oneof"`
}

type ToGuest_Stat struct {
	// Opens a call: what a path is, through its links.
	Stat *Stat `protobuf:"bytes,10,opt,name=stat,oneof"`
}

type ToGuest_Lstat struct {
	// Opens a call: what a path is, with no link followed.
	Lstat *Lstat `protobuf:"bytes,11,opt,name=lstat,oneof"`
}

type ToGuest_Readdir struct {
	// Opens a call: the names in a folder.
	Readdir *Readdir `protobuf:"bytes,12,opt,name=readdir,oneof"`
}

type ToGuest_Unlink struct {
	// Opens a call: remove one name.
	Unlink *Unlink `protobuf:"bytes,13,opt,name=unlink,oneof"`
}

type ToGuest_Env struct {
	// Opens a call: the env that the guest agent started with.
	Env *Env `protobuf:"bytes,14,opt,name=env,oneof"`
}

type ToGuest_StreamRead struct {
	// Opens a call: read one file beneath a root, in parts.
	StreamRead *StreamRead `protobuf:"bytes,15,opt,name=stream_read,json=streamRead,oneof"`
}

type ToGuest_Credit struct {
	// Of a StreamRead: more bytes that it may send.
	Credit *Credit `protobuf:"bytes,16,opt,name=credit,oneof"`
}

type ToGuest_StreamWrite struct {
	// Opens a call: write one new file beneath a root, in parts.
	StreamWrite *StreamWrite `protobuf:"bytes,17,opt,name=stream_write,json=streamWrite,oneof"`
}

type ToGuest_Chunk struct {
	// Of a StreamWrite: its next bytes.
	Chunk *Chunk `protobuf:"bytes,18,opt,name=chunk,oneof"`
}

type ToGuest_Close struct {
	// Of a StreamWrite: it has no more bytes.
	Close *Close `protobuf:"bytes,19,opt,name=close,oneof"`
}

type ToGuest_Cancel struct {
	// Of a StreamRead or a StreamWrite: end it now.
	Cancel *Cancel `protobuf:"bytes,20,opt,name=cancel,oneof"`
}

type ToGuest_Mkdir struct {
	// Opens a call: make a folder beneath a root.
	Mkdir *Mkdir `protobuf:"bytes,21,opt,name=mkdir,oneof"`
}

type ToGuest_Rename struct {
	// Opens a call: move one name beneath a root.
	Rename *Rename `protobuf:"bytes,22,opt,name=rename,oneof"`
}

type ToGuest_Remove struct {
	// Opens a call: remove a file, a link or a folder beneath a root.
	Remove *Remove `protobuf:"bytes,23,opt,name=remove,oneof"`
}

type ToGuest_DefaultAcl struct {
	// Opens a call: set the default ACL of ADR-0005 on a folder beneath a root.
	DefaultAcl *DefaultAcl `protobuf:"bytes,24,opt,name=default_acl,json=defaultAcl,oneof"`
}

type ToGuest_FillFile struct {
	// Opens a call, in a Command pod alone: make a file whose text can hold secrets.
	FillFile *FillFile `protobuf:"bytes,25,opt,name=fill_file,json=fillFile,oneof"`
}

func (*ToGuest_Spawn) isToGuest_Frame() {}

func (*ToGuest_Stdin) isToGuest_Frame() {}

func (*ToGuest_StdinEnd) isToGuest_Frame() {}

func (*ToGuest_Signal) isToGuest_Frame() {}

func (*ToGuest_Pause) isToGuest_Frame() {}

func (*ToGuest_Resume) isToGuest_Frame() {}

func (*ToGuest_Read) isToGuest_Frame() {}

func (*ToGuest_Write) isToGuest_Frame() {}

func (*ToGuest_Stat) isToGuest_Frame() {}

func (*ToGuest_Lstat) isToGuest_Frame() {}

func (*ToGuest_Readdir) isToGuest_Frame() {}

func (*ToGuest_Unlink) isToGuest_Frame() {}

func (*ToGuest_Env) isToGuest_Frame() {}

func (*ToGuest_StreamRead) isToGuest_Frame() {}

func (*ToGuest_Credit) isToGuest_Frame() {}

func (*ToGuest_StreamWrite) isToGuest_Frame() {}

func (*ToGuest_Chunk) isToGuest_Frame() {}

func (*ToGuest_Close) isToGuest_Frame() {}

func (*ToGuest_Cancel) isToGuest_Frame() {}

func (*ToGuest_Mkdir) isToGuest_Frame() {}

func (*ToGuest_Rename) isToGuest_Frame() {}

func (*ToGuest_Remove) isToGuest_Frame() {}

func (*ToGuest_DefaultAcl) isToGuest_Frame() {}

func (*ToGuest_FillFile) isToGuest_Frame() {}

// FromGuest is one frame from the guest agent to the Harness or the Effector.
type FromGuest struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The number of the call that this frame answers. 0 for a Hello and for an event, and only for them.
	Call *uint32 `protobuf:"varint,1,opt,name=call" json:"call,omitempty"`
	// What the frame says.
	//
	// Types that are valid to be assigned to Frame:
	//
	//	*FromGuest_Hello
	//	*FromGuest_Error
	//	*FromGuest_Done
	//	*FromGuest_Started
	//	*FromGuest_Output
	//	*FromGuest_Exit
	//	*FromGuest_ReadResult
	//	*FromGuest_StatResult
	//	*FromGuest_LstatResult
	//	*FromGuest_ReaddirResult
	//	*FromGuest_EnvResult
	//	*FromGuest_ReadOpened
	//	*FromGuest_Part
	//	*FromGuest_ReadEnd
	//	*FromGuest_WriteOpened
	//	*FromGuest_Wrote
	//	*FromGuest_WriteEnd
	//	*FromGuest_RemoveResult
	//	*FromGuest_MemoryKill
	//	*FromGuest_MemoryPeak
	Frame         isFromGuest_Frame `protobuf_oneof:"frame"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *FromGuest) Reset() {
	*x = FromGuest{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[1]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *FromGuest) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*FromGuest) ProtoMessage() {}

func (x *FromGuest) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[1]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use FromGuest.ProtoReflect.Descriptor instead.
func (*FromGuest) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{1}
}

func (x *FromGuest) GetCall() uint32 {
	if x != nil && x.Call != nil {
		return *x.Call
	}
	return 0
}

func (x *FromGuest) GetFrame() isFromGuest_Frame {
	if x != nil {
		return x.Frame
	}
	return nil
}

func (x *FromGuest) GetHello() *Hello {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Hello); ok {
			return x.Hello
		}
	}
	return nil
}

func (x *FromGuest) GetError() *Error {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Error); ok {
			return x.Error
		}
	}
	return nil
}

func (x *FromGuest) GetDone() *Done {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Done); ok {
			return x.Done
		}
	}
	return nil
}

func (x *FromGuest) GetStarted() *Started {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Started); ok {
			return x.Started
		}
	}
	return nil
}

func (x *FromGuest) GetOutput() *Output {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Output); ok {
			return x.Output
		}
	}
	return nil
}

func (x *FromGuest) GetExit() *Exit {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Exit); ok {
			return x.Exit
		}
	}
	return nil
}

func (x *FromGuest) GetReadResult() *ReadResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_ReadResult); ok {
			return x.ReadResult
		}
	}
	return nil
}

func (x *FromGuest) GetStatResult() *StatResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_StatResult); ok {
			return x.StatResult
		}
	}
	return nil
}

func (x *FromGuest) GetLstatResult() *LstatResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_LstatResult); ok {
			return x.LstatResult
		}
	}
	return nil
}

func (x *FromGuest) GetReaddirResult() *ReaddirResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_ReaddirResult); ok {
			return x.ReaddirResult
		}
	}
	return nil
}

func (x *FromGuest) GetEnvResult() *EnvResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_EnvResult); ok {
			return x.EnvResult
		}
	}
	return nil
}

func (x *FromGuest) GetReadOpened() *ReadOpened {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_ReadOpened); ok {
			return x.ReadOpened
		}
	}
	return nil
}

func (x *FromGuest) GetPart() *Part {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Part); ok {
			return x.Part
		}
	}
	return nil
}

func (x *FromGuest) GetReadEnd() *ReadEnd {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_ReadEnd); ok {
			return x.ReadEnd
		}
	}
	return nil
}

func (x *FromGuest) GetWriteOpened() *WriteOpened {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_WriteOpened); ok {
			return x.WriteOpened
		}
	}
	return nil
}

func (x *FromGuest) GetWrote() *Wrote {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_Wrote); ok {
			return x.Wrote
		}
	}
	return nil
}

func (x *FromGuest) GetWriteEnd() *WriteEnd {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_WriteEnd); ok {
			return x.WriteEnd
		}
	}
	return nil
}

func (x *FromGuest) GetRemoveResult() *RemoveResult {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_RemoveResult); ok {
			return x.RemoveResult
		}
	}
	return nil
}

func (x *FromGuest) GetMemoryKill() *MemoryKill {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_MemoryKill); ok {
			return x.MemoryKill
		}
	}
	return nil
}

func (x *FromGuest) GetMemoryPeak() *MemoryPeak {
	if x != nil {
		if x, ok := x.Frame.(*FromGuest_MemoryPeak); ok {
			return x.MemoryPeak
		}
	}
	return nil
}

type isFromGuest_Frame interface {
	isFromGuest_Frame()
}

type FromGuest_Hello struct {
	// The first frame of a connection, and no later one.
	Hello *Hello `protobuf:"bytes,2,opt,name=hello,oneof"`
}

type FromGuest_Error struct {
	// The last frame of a call that failed, of any kind.
	Error *Error `protobuf:"bytes,3,opt,name=error,oneof"`
}

type FromGuest_Done struct {
	// The last frame of a Write, an Unlink, a Mkdir, a Rename or a DefaultAcl that was done.
	Done *Done `protobuf:"bytes,4,opt,name=done,oneof"`
}

type FromGuest_Started struct {
	// Of a Spawn: the process started.
	Started *Started `protobuf:"bytes,5,opt,name=started,oneof"`
}

type FromGuest_Output struct {
	// Of a Spawn: a part of its output.
	Output *Output `protobuf:"bytes,6,opt,name=output,oneof"`
}

type FromGuest_Exit struct {
	// Of a Spawn: the last frame.
	Exit *Exit `protobuf:"bytes,7,opt,name=exit,oneof"`
}

type FromGuest_ReadResult struct {
	// The last frame of a Read.
	ReadResult *ReadResult `protobuf:"bytes,8,opt,name=read_result,json=readResult,oneof"`
}

type FromGuest_StatResult struct {
	// The last frame of a Stat.
	StatResult *StatResult `protobuf:"bytes,9,opt,name=stat_result,json=statResult,oneof"`
}

type FromGuest_LstatResult struct {
	// The last frame of an Lstat.
	LstatResult *LstatResult `protobuf:"bytes,10,opt,name=lstat_result,json=lstatResult,oneof"`
}

type FromGuest_ReaddirResult struct {
	// The last frame of a Readdir.
	ReaddirResult *ReaddirResult `protobuf:"bytes,11,opt,name=readdir_result,json=readdirResult,oneof"`
}

type FromGuest_EnvResult struct {
	// The last frame of an Env.
	EnvResult *EnvResult `protobuf:"bytes,12,opt,name=env_result,json=envResult,oneof"`
}

type FromGuest_ReadOpened struct {
	// Of a StreamRead: the first answer.
	ReadOpened *ReadOpened `protobuf:"bytes,13,opt,name=read_opened,json=readOpened,oneof"`
}

type FromGuest_Part struct {
	// Of a StreamRead: the next part.
	Part *Part `protobuf:"bytes,14,opt,name=part,oneof"`
}

type FromGuest_ReadEnd struct {
	// Of a StreamRead: the last frame.
	ReadEnd *ReadEnd `protobuf:"bytes,15,opt,name=read_end,json=readEnd,oneof"`
}

type FromGuest_WriteOpened struct {
	// Of a StreamWrite: the first answer.
	WriteOpened *WriteOpened `protobuf:"bytes,16,opt,name=write_opened,json=writeOpened,oneof"`
}

type FromGuest_Wrote struct {
	// Of a StreamWrite: a chunk was written.
	Wrote *Wrote `protobuf:"bytes,17,opt,name=wrote,oneof"`
}

type FromGuest_WriteEnd struct {
	// Of a StreamWrite: the last frame.
	WriteEnd *WriteEnd `protobuf:"bytes,18,opt,name=write_end,json=writeEnd,oneof"`
}

type FromGuest_RemoveResult struct {
	// The last frame of a Remove.
	RemoveResult *RemoveResult `protobuf:"bytes,19,opt,name=remove_result,json=removeResult,oneof"`
}

type FromGuest_MemoryKill struct {
	// An event, to the Harness alone: the guest agent's memory guard, or the kernel, killed processes.
	MemoryKill *MemoryKill `protobuf:"bytes,20,opt,name=memory_kill,json=memoryKill,oneof"`
}

type FromGuest_MemoryPeak struct {
	// An event, to the Harness alone: the largest memory use so far.
	MemoryPeak *MemoryPeak `protobuf:"bytes,21,opt,name=memory_peak,json=memoryPeak,oneof"`
}

func (*FromGuest_Hello) isFromGuest_Frame() {}

func (*FromGuest_Error) isFromGuest_Frame() {}

func (*FromGuest_Done) isFromGuest_Frame() {}

func (*FromGuest_Started) isFromGuest_Frame() {}

func (*FromGuest_Output) isFromGuest_Frame() {}

func (*FromGuest_Exit) isFromGuest_Frame() {}

func (*FromGuest_ReadResult) isFromGuest_Frame() {}

func (*FromGuest_StatResult) isFromGuest_Frame() {}

func (*FromGuest_LstatResult) isFromGuest_Frame() {}

func (*FromGuest_ReaddirResult) isFromGuest_Frame() {}

func (*FromGuest_EnvResult) isFromGuest_Frame() {}

func (*FromGuest_ReadOpened) isFromGuest_Frame() {}

func (*FromGuest_Part) isFromGuest_Frame() {}

func (*FromGuest_ReadEnd) isFromGuest_Frame() {}

func (*FromGuest_WriteOpened) isFromGuest_Frame() {}

func (*FromGuest_Wrote) isFromGuest_Frame() {}

func (*FromGuest_WriteEnd) isFromGuest_Frame() {}

func (*FromGuest_RemoveResult) isFromGuest_Frame() {}

func (*FromGuest_MemoryKill) isFromGuest_Frame() {}

func (*FromGuest_MemoryPeak) isFromGuest_Frame() {}

// Hello says which pod the connection is from. The peer compares it in constant time, and closes a
// connection whose hello is wrong or late with no answer (ADR-0084).
type Hello struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The value of this listener for this pod: 1 to 200 characters of `A-Za-z0-9._~+/=-`.
	Value         *string `protobuf:"bytes,1,opt,name=value" json:"value,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Hello) Reset() {
	*x = Hello{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[2]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Hello) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Hello) ProtoMessage() {}

func (x *Hello) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[2]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Hello.ProtoReflect.Descriptor instead.
func (*Hello) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{2}
}

func (x *Hello) GetValue() string {
	if x != nil && x.Value != nil {
		return *x.Value
	}
	return ""
}

// Error is the last frame of a call that failed.
type Error struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// An errno by its C name (ENOENT), or one of the guest agent's own codes, which no errno has:
	//
	//	ETOOLARGE  the file or the folder is larger than the `max` of the request: of a Read, a Readdir or a
	//	           StreamRead, and of no other one. A peer ends the connection when another request gets it;
	//	ENOTREG    the path is a FIFO, a socket or a device, and the request reads or writes only a file.
	//
	// `E` and then 1 to 20 characters of `A-Z` and `0-9`.
	Code *string `protobuf:"bytes,1,opt,name=code" json:"code,omitempty"`
	// The reason, in words for a person. It can be empty. The guest agent cuts it to 64 KiB, and a peer cuts it to
	// its own bound.
	Message       *string `protobuf:"bytes,2,opt,name=message" json:"message,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Error) Reset() {
	*x = Error{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[3]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Error) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Error) ProtoMessage() {}

func (x *Error) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[3]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Error.ProtoReflect.Descriptor instead.
func (*Error) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{3}
}

func (x *Error) GetCode() string {
	if x != nil && x.Code != nil {
		return *x.Code
	}
	return ""
}

func (x *Error) GetMessage() string {
	if x != nil && x.Message != nil {
		return *x.Message
	}
	return ""
}

// Done says that the call was done, and nothing more.
type Done struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Done) Reset() {
	*x = Done{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[4]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Done) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Done) ProtoMessage() {}

func (x *Done) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[4]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Done.ProtoReflect.Descriptor instead.
func (*Done) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{4}
}

// Spawn starts a process, in a process group of its own, with pipes for its output. The answers: Error,
// when it did not start; or Started, each Output, and Exit, the last frame. Error in the place of Exit says that a
// later frame of the call was wrong (above).
type Spawn struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The program and its arguments: at least one, and the first is not empty. The guest agent finds the
	// first on the `PATH` of `env`. The limits here and of `env` are above what Linux can start, so a program with
	// too many or too long arguments is still Linux's own E2BIG.
	Argv []string `protobuf:"bytes,1,rep,name=argv" json:"argv,omitempty"`
	// The env of the process. The guest agent adds the end of `PATH` and git's default identity (ADR-0037),
	// and nothing else of its own env.
	Env map[string]string `protobuf:"bytes,2,rep,name=env" json:"env,omitempty" protobuf_key:"bytes,1,opt,name=key" protobuf_val:"bytes,2,opt,name=value"`
	// The folder that the process starts in, absolute.
	//
	// Types that are valid to be assigned to Folder:
	//
	//	*Spawn_Cwd
	//	*Spawn_CwdNoLink
	Folder isSpawn_Folder `protobuf_oneof:"folder"`
	// True: its stdin is a pipe, which Stdin and StdinEnd use. False: its stdin is /dev/null.
	Stdin *bool `protobuf:"varint,4,opt,name=stdin" json:"stdin,omitempty"`
	// What becomes of the process group when the connection ends.
	AtEnd *AtEnd `protobuf:"varint,5,opt,name=at_end,json=atEnd,enum=jr2.guest.v1.AtEnd" json:"at_end,omitempty"`
	// The oom_score_adj of the process (ADR-0061).
	//
	// Types that are valid to be assigned to Oom:
	//
	//	*Spawn_OomScoreAdj
	//	*Spawn_OomInherit
	Oom isSpawn_Oom `protobuf_oneof:"oom"`
	// True: the process is a guest harness's own (ADR-0086), and the memory guard spares it, but not its
	// descendants (ADR-0061). False: the guard spares nothing of this spawn. True is EINVAL on the
	// Effector's connection and in a Command pod.
	GuestHarness *bool `protobuf:"varint,7,opt,name=guest_harness,json=guestHarness" json:"guest_harness,omitempty"`
	// Env variables whose values the guest agent takes from the pod's secret files, so that no value is in
	// a frame (ADR-0068). A name may not be in `env` too. EINVAL where the pod is not a Command pod.
	SecretEnv     map[string]*SecretRef `protobuf:"bytes,8,rep,name=secret_env,json=secretEnv" json:"secret_env,omitempty" protobuf_key:"bytes,1,opt,name=key" protobuf_val:"bytes,2,opt,name=value"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Spawn) Reset() {
	*x = Spawn{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[5]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Spawn) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Spawn) ProtoMessage() {}

func (x *Spawn) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[5]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Spawn.ProtoReflect.Descriptor instead.
func (*Spawn) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{5}
}

func (x *Spawn) GetArgv() []string {
	if x != nil {
		return x.Argv
	}
	return nil
}

func (x *Spawn) GetEnv() map[string]string {
	if x != nil {
		return x.Env
	}
	return nil
}

func (x *Spawn) GetFolder() isSpawn_Folder {
	if x != nil {
		return x.Folder
	}
	return nil
}

func (x *Spawn) GetCwd() string {
	if x != nil {
		if x, ok := x.Folder.(*Spawn_Cwd); ok {
			return x.Cwd
		}
	}
	return ""
}

func (x *Spawn) GetCwdNoLink() string {
	if x != nil {
		if x, ok := x.Folder.(*Spawn_CwdNoLink); ok {
			return x.CwdNoLink
		}
	}
	return ""
}

func (x *Spawn) GetStdin() bool {
	if x != nil && x.Stdin != nil {
		return *x.Stdin
	}
	return false
}

func (x *Spawn) GetAtEnd() AtEnd {
	if x != nil && x.AtEnd != nil {
		return *x.AtEnd
	}
	return AtEnd_AT_END_UNSPECIFIED
}

func (x *Spawn) GetOom() isSpawn_Oom {
	if x != nil {
		return x.Oom
	}
	return nil
}

func (x *Spawn) GetOomScoreAdj() int32 {
	if x != nil {
		if x, ok := x.Oom.(*Spawn_OomScoreAdj); ok {
			return x.OomScoreAdj
		}
	}
	return 0
}

func (x *Spawn) GetOomInherit() *Inherit {
	if x != nil {
		if x, ok := x.Oom.(*Spawn_OomInherit); ok {
			return x.OomInherit
		}
	}
	return nil
}

func (x *Spawn) GetGuestHarness() bool {
	if x != nil && x.GuestHarness != nil {
		return *x.GuestHarness
	}
	return false
}

func (x *Spawn) GetSecretEnv() map[string]*SecretRef {
	if x != nil {
		return x.SecretEnv
	}
	return nil
}

type isSpawn_Folder interface {
	isSpawn_Folder()
}

type Spawn_Cwd struct {
	// This one. The guest agent follows each link of the path.
	Cwd string `protobuf:"bytes,3,opt,name=cwd,oneof"`
}

type Spawn_CwdNoLink struct {
	// This one, and no part of the path is a link. The guest agent opens the folder with openat2(2), and the process
	// starts in the folder that it opened, so a link that a program puts there later has no effect. A link is ELOOP,
	// and a kernel with no openat2 is ENOSYS. The peer names a folder in this way after it judged the path.
	CwdNoLink string `protobuf:"bytes,10,opt,name=cwd_no_link,json=cwdNoLink,oneof"`
}

func (*Spawn_Cwd) isSpawn_Folder() {}

func (*Spawn_CwdNoLink) isSpawn_Folder() {}

type isSpawn_Oom interface {
	isSpawn_Oom()
}

type Spawn_OomScoreAdj struct {
	// This value, -1000 to 1000.
	OomScoreAdj int32 `protobuf:"varint,6,opt,name=oom_score_adj,json=oomScoreAdj,oneof"`
}

type Spawn_OomInherit struct {
	// The one that it inherits.
	OomInherit *Inherit `protobuf:"bytes,9,opt,name=oom_inherit,json=oomInherit,oneof"`
}

func (*Spawn_OomScoreAdj) isSpawn_Oom() {}

func (*Spawn_OomInherit) isSpawn_Oom() {}

// Inherit says that a process takes a value from the guest agent, its parent.
type Inherit struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Inherit) Reset() {
	*x = Inherit{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[6]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Inherit) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Inherit) ProtoMessage() {}

func (x *Inherit) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[6]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Inherit.ProtoReflect.Descriptor instead.
func (*Inherit) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{6}
}

// SecretRef names one secret file of a Command pod: a name of 1 to 253 characters of `A-Za-z0-9._-`, with
// no `.` first. A file that is not there is ENOENT. A file of more than 1 MiB, or with a NUL, is EINVAL.
type SecretRef struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// What the variable gets.
	//
	// Types that are valid to be assigned to Give:
	//
	//	*SecretRef_ValueOf
	//	*SecretRef_PathOf
	Give          isSecretRef_Give `protobuf_oneof:"give"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *SecretRef) Reset() {
	*x = SecretRef{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[7]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *SecretRef) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*SecretRef) ProtoMessage() {}

func (x *SecretRef) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[7]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use SecretRef.ProtoReflect.Descriptor instead.
func (*SecretRef) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{7}
}

func (x *SecretRef) GetGive() isSecretRef_Give {
	if x != nil {
		return x.Give
	}
	return nil
}

func (x *SecretRef) GetValueOf() string {
	if x != nil {
		if x, ok := x.Give.(*SecretRef_ValueOf); ok {
			return x.ValueOf
		}
	}
	return ""
}

func (x *SecretRef) GetPathOf() string {
	if x != nil {
		if x, ok := x.Give.(*SecretRef_PathOf); ok {
			return x.PathOf
		}
	}
	return ""
}

type isSecretRef_Give interface {
	isSecretRef_Give()
}

type SecretRef_ValueOf struct {
	// The value of the secret of this name, with one newline at its end taken off.
	ValueOf string `protobuf:"bytes,1,opt,name=value_of,json=valueOf,oneof"`
}

type SecretRef_PathOf struct {
	// The path of the file of the secret of this name.
	PathOf string `protobuf:"bytes,2,opt,name=path_of,json=pathOf,oneof"`
}

func (*SecretRef_ValueOf) isSecretRef_Give() {}

func (*SecretRef_PathOf) isSecretRef_Give() {}

// Stdin gives bytes to the stdin of a Spawn with `stdin`. The guest agent holds what the process does not read yet, at
// most 64 MiB: a Stdin that would pass that is EINVAL, and so is one after StdinEnd. What comes after the process
// closed its stdin goes nowhere.
type Stdin struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The bytes, at most 1 MiB.
	Data          []byte `protobuf:"bytes,1,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Stdin) Reset() {
	*x = Stdin{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[8]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Stdin) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Stdin) ProtoMessage() {}

func (x *Stdin) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[8]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Stdin.ProtoReflect.Descriptor instead.
func (*Stdin) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{8}
}

func (x *Stdin) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// StdinEnd closes the stdin of a Spawn, after the bytes that came before it. A second one does nothing.
type StdinEnd struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *StdinEnd) Reset() {
	*x = StdinEnd{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[9]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *StdinEnd) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*StdinEnd) ProtoMessage() {}

func (x *StdinEnd) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[9]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use StdinEnd.ProtoReflect.Descriptor instead.
func (*StdinEnd) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{9}
}

// Signal sends a signal to the process group of a Spawn. The group can live longer than its first process:
// for 5 minutes after Exit, a Signal still goes to it. A group that has ended takes nothing.
type Signal struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The signal's name on Linux: `SIGTERM`.
	Name          *string `protobuf:"bytes,1,opt,name=name" json:"name,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Signal) Reset() {
	*x = Signal{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[10]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Signal) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Signal) ProtoMessage() {}

func (x *Signal) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[10]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Signal.ProtoReflect.Descriptor instead.
func (*Signal) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{10}
}

func (x *Signal) GetName() string {
	if x != nil && x.Name != nil {
		return *x.Name
	}
	return ""
}

// Pause stops the reads of a Spawn's output. Its pipes fill, and then its writes wait. The output that the
// guest agent read before the Pause still comes, and so does what is on the way. A peer whose reader does not read
// bounds what it holds of the output, and ends the process when more than that comes: the Harness holds 16 MiB.
type Pause struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Pause) Reset() {
	*x = Pause{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[11]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Pause) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Pause) ProtoMessage() {}

func (x *Pause) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[11]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Pause.ProtoReflect.Descriptor instead.
func (*Pause) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{11}
}

// Resume starts the reads of a Spawn's output again.
type Resume struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Resume) Reset() {
	*x = Resume{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[12]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Resume) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Resume) ProtoMessage() {}

func (x *Resume) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[12]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Resume.ProtoReflect.Descriptor instead.
func (*Resume) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{12}
}

// Started says that the process of a Spawn runs.
type Started struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// Its process id in the pod: 2 or more. It names a process of the Sandbox, and nothing outside it.
	Pid           *uint32 `protobuf:"varint,1,opt,name=pid" json:"pid,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Started) Reset() {
	*x = Started{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[13]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Started) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Started) ProtoMessage() {}

func (x *Started) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[13]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Started.ProtoReflect.Descriptor instead.
func (*Started) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{13}
}

func (x *Started) GetPid() uint32 {
	if x != nil && x.Pid != nil {
		return *x.Pid
	}
	return 0
}

// Output is a part of a Spawn's output.
type Output struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// Where the process wrote it.
	Stream *OutputStream `protobuf:"varint,1,opt,name=stream,enum=jr2.guest.v1.OutputStream" json:"stream,omitempty"`
	// The bytes: 1 to 64 KiB.
	Data          []byte `protobuf:"bytes,2,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Output) Reset() {
	*x = Output{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[14]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Output) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Output) ProtoMessage() {}

func (x *Output) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[14]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Output.ProtoReflect.Descriptor instead.
func (*Output) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{14}
}

func (x *Output) GetStream() OutputStream {
	if x != nil && x.Stream != nil {
		return *x.Stream
	}
	return OutputStream_OUTPUT_STREAM_UNSPECIFIED
}

func (x *Output) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// Exit is the last frame of a Spawn that started. It comes when the process has ended and its pipes have
// ended, or were quiet for a short time: a background process that holds the pipes does not hold the call.
type Exit struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How the process ended.
	//
	// Types that are valid to be assigned to End:
	//
	//	*Exit_Code
	//	*Exit_Signal
	//	*Exit_Unknown
	End           isExit_End `protobuf_oneof:"end"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Exit) Reset() {
	*x = Exit{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[15]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Exit) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Exit) ProtoMessage() {}

func (x *Exit) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[15]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Exit.ProtoReflect.Descriptor instead.
func (*Exit) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{15}
}

func (x *Exit) GetEnd() isExit_End {
	if x != nil {
		return x.End
	}
	return nil
}

func (x *Exit) GetCode() uint32 {
	if x != nil {
		if x, ok := x.End.(*Exit_Code); ok {
			return x.Code
		}
	}
	return 0
}

func (x *Exit) GetSignal() string {
	if x != nil {
		if x, ok := x.End.(*Exit_Signal); ok {
			return x.Signal
		}
	}
	return ""
}

func (x *Exit) GetUnknown() *ExitUnknown {
	if x != nil {
		if x, ok := x.End.(*Exit_Unknown); ok {
			return x.Unknown
		}
	}
	return nil
}

type isExit_End interface {
	isExit_End()
}

type Exit_Code struct {
	// Its exit code, 0 to 255.
	Code uint32 `protobuf:"varint,1,opt,name=code,oneof"`
}

type Exit_Signal struct {
	// The name of the signal that ended it: `SIG` and then 1 to 10 characters of `A-Z` and `0-9`.
	Signal string `protobuf:"bytes,2,opt,name=signal,oneof"`
}

type Exit_Unknown struct {
	// The guest agent could not read how it ended. A peer never takes this as success.
	Unknown *ExitUnknown `protobuf:"bytes,3,opt,name=unknown,oneof"`
}

func (*Exit_Code) isExit_End() {}

func (*Exit_Signal) isExit_End() {}

func (*Exit_Unknown) isExit_End() {}

// ExitUnknown says that the guest agent has no exit status of a process that ended.
type ExitUnknown struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ExitUnknown) Reset() {
	*x = ExitUnknown{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[16]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ExitUnknown) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ExitUnknown) ProtoMessage() {}

func (x *ExitUnknown) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[16]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ExitUnknown.ProtoReflect.Descriptor instead.
func (*ExitUnknown) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{16}
}

// Read reads one whole regular file. The answer: ReadResult or Error.
type Read struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The file.
	Path *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	// The most bytes: 0 or more. A longer file is ETOOLARGE, and none of its bytes are sent. So is a file of more
	// than 63 MiB, for each `max`: the limit of a ReadResult, which leaves room in the frame.
	Max           *uint64 `protobuf:"varint,2,opt,name=max" json:"max,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Read) Reset() {
	*x = Read{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[17]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Read) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Read) ProtoMessage() {}

func (x *Read) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[17]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Read.ProtoReflect.Descriptor instead.
func (*Read) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{17}
}

func (x *Read) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *Read) GetMax() uint64 {
	if x != nil && x.Max != nil {
		return *x.Max
	}
	return 0
}

// ReadResult is the last frame of a Read.
type ReadResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The whole file: at most the `max` of the Read, and at most 63 MiB. Empty: the file is empty.
	Data          []byte `protobuf:"bytes,1,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ReadResult) Reset() {
	*x = ReadResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[18]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ReadResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ReadResult) ProtoMessage() {}

func (x *ReadResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[18]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ReadResult.ProtoReflect.Descriptor instead.
func (*ReadResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{18}
}

func (x *ReadResult) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// Write writes one whole regular file, and makes its missing folders first. It replaces what the file held.
// The answer: Done or Error.
type Write struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The file.
	Path *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	// All that the file holds after the call, at most 63 MiB. Empty: an empty file.
	Data          []byte `protobuf:"bytes,2,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Write) Reset() {
	*x = Write{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[19]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Write) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Write) ProtoMessage() {}

func (x *Write) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[19]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Write.ProtoReflect.Descriptor instead.
func (*Write) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{19}
}

func (x *Write) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *Write) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// Stat asks what a path is. The answer: StatResult or Error.
type Stat struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The path.
	Path          *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Stat) Reset() {
	*x = Stat{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[20]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Stat) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Stat) ProtoMessage() {}

func (x *Stat) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[20]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Stat.ProtoReflect.Descriptor instead.
func (*Stat) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{20}
}

func (x *Stat) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

// StatResult is the last frame of a Stat.
type StatResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// What the path is.
	Kind *StatKind `protobuf:"varint,1,opt,name=kind,enum=jr2.guest.v1.StatKind" json:"kind,omitempty"`
	// Its size in bytes.
	Size *uint64 `protobuf:"varint,2,opt,name=size" json:"size,omitempty"`
	// When it was last changed, in milliseconds since 1970. A time before 1970 is below 0.
	MtimeMs *int64 `protobuf:"varint,3,opt,name=mtime_ms,json=mtimeMs" json:"mtime_ms,omitempty"`
	// The path with each link resolved: absolute, at most 4096 bytes, with no NUL.
	Realpath      *string `protobuf:"bytes,4,opt,name=realpath" json:"realpath,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *StatResult) Reset() {
	*x = StatResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[21]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *StatResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*StatResult) ProtoMessage() {}

func (x *StatResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[21]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use StatResult.ProtoReflect.Descriptor instead.
func (*StatResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{21}
}

func (x *StatResult) GetKind() StatKind {
	if x != nil && x.Kind != nil {
		return *x.Kind
	}
	return StatKind_STAT_KIND_UNSPECIFIED
}

func (x *StatResult) GetSize() uint64 {
	if x != nil && x.Size != nil {
		return *x.Size
	}
	return 0
}

func (x *StatResult) GetMtimeMs() int64 {
	if x != nil && x.MtimeMs != nil {
		return *x.MtimeMs
	}
	return 0
}

func (x *StatResult) GetRealpath() string {
	if x != nil && x.Realpath != nil {
		return *x.Realpath
	}
	return ""
}

// Lstat asks what a path is, and does not follow a link that the path names. The answer: LstatResult or
// Error.
type Lstat struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The path.
	Path          *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Lstat) Reset() {
	*x = Lstat{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[22]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Lstat) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Lstat) ProtoMessage() {}

func (x *Lstat) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[22]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Lstat.ProtoReflect.Descriptor instead.
func (*Lstat) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{22}
}

func (x *Lstat) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

// LstatResult is the last frame of an Lstat.
type LstatResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// What the path is.
	Kind *FileKind `protobuf:"varint,1,opt,name=kind,enum=jr2.guest.v1.FileKind" json:"kind,omitempty"`
	// Its size in bytes.
	Size *uint64 `protobuf:"varint,2,opt,name=size" json:"size,omitempty"`
	// When it was last changed, in milliseconds since 1970. A time before 1970 is below 0.
	MtimeMs *int64 `protobuf:"varint,3,opt,name=mtime_ms,json=mtimeMs" json:"mtime_ms,omitempty"`
	// The text that a link holds, with no NUL. Empty for each other kind, and only there: a link with no text, which a
	// FUSE file system can give, is Error with EOVERFLOW. Linux holds at most 4096
	// bytes, and each wrong byte becomes U+FFFD, which is 3 bytes: so at most 12288.
	Target        *string `protobuf:"bytes,4,opt,name=target" json:"target,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *LstatResult) Reset() {
	*x = LstatResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[23]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *LstatResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*LstatResult) ProtoMessage() {}

func (x *LstatResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[23]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use LstatResult.ProtoReflect.Descriptor instead.
func (*LstatResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{23}
}

func (x *LstatResult) GetKind() FileKind {
	if x != nil && x.Kind != nil {
		return *x.Kind
	}
	return FileKind_FILE_KIND_UNSPECIFIED
}

func (x *LstatResult) GetSize() uint64 {
	if x != nil && x.Size != nil {
		return *x.Size
	}
	return 0
}

func (x *LstatResult) GetMtimeMs() int64 {
	if x != nil && x.MtimeMs != nil {
		return *x.MtimeMs
	}
	return 0
}

func (x *LstatResult) GetTarget() string {
	if x != nil && x.Target != nil {
		return *x.Target
	}
	return ""
}

// Readdir asks for the names in a folder. The answer: ReaddirResult or Error.
type Readdir struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The folder.
	Path *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	// The most names: 0 to 100,001. A folder with more is ETOOLARGE, and none of its names are sent. The largest is
	// what a Handoff lists: 100,000 Git LFS objects, and one name more to see that there are too many.
	Max           *uint32 `protobuf:"varint,2,opt,name=max" json:"max,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Readdir) Reset() {
	*x = Readdir{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[24]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Readdir) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Readdir) ProtoMessage() {}

func (x *Readdir) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[24]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Readdir.ProtoReflect.Descriptor instead.
func (*Readdir) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{24}
}

func (x *Readdir) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *Readdir) GetMax() uint32 {
	if x != nil && x.Max != nil {
		return *x.Max
	}
	return 0
}

// ReaddirResult is the last frame of a Readdir.
type ReaddirResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The names, at most the `max` of the Readdir. The guest agent sorts them by their bytes. A peer does not check
	// that, and takes a name that is there two times: U+FFFD and the cut can make two names one. No name is empty, `.` or `..`, or holds a `/` or a
	// NUL, and each is at most 255 bytes, the longest name on Linux: a name that U+FFFD makes longer is cut. The most
	// names, each at its longest, fit in the bound of the frame.
	Names         []string `protobuf:"bytes,1,rep,name=names" json:"names,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ReaddirResult) Reset() {
	*x = ReaddirResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[25]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ReaddirResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ReaddirResult) ProtoMessage() {}

func (x *ReaddirResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[25]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ReaddirResult.ProtoReflect.Descriptor instead.
func (*ReaddirResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{25}
}

func (x *ReaddirResult) GetNames() []string {
	if x != nil {
		return x.Names
	}
	return nil
}

// Unlink removes one name. It never removes a folder, and never what a link names. The answer: Done or
// Error.
type Unlink struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The path.
	Path          *string `protobuf:"bytes,1,opt,name=path" json:"path,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Unlink) Reset() {
	*x = Unlink{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[26]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Unlink) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Unlink) ProtoMessage() {}

func (x *Unlink) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[26]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Unlink.ProtoReflect.Descriptor instead.
func (*Unlink) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{26}
}

func (x *Unlink) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

// Env asks for the env that the guest agent started with. The answer: EnvResult or Error.
type Env struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Env) Reset() {
	*x = Env{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[27]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Env) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Env) ProtoMessage() {}

func (x *Env) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[27]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Env.ProtoReflect.Descriptor instead.
func (*Env) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{27}
}

// EnvResult is the last frame of an Env.
type EnvResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The env, less each name that starts with `JR2_GUEST_`. At most 4096 names; a name has 1 to 1024
	// bytes and no `=`; a value has at most 128 KiB; and no NUL. Each name and value with 2 bytes more for each
	// variable have at most 2 MiB together.
	Env           map[string]string `protobuf:"bytes,1,rep,name=env" json:"env,omitempty" protobuf_key:"bytes,1,opt,name=key" protobuf_val:"bytes,2,opt,name=value"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *EnvResult) Reset() {
	*x = EnvResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[28]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *EnvResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*EnvResult) ProtoMessage() {}

func (x *EnvResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[28]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use EnvResult.ProtoReflect.Descriptor instead.
func (*EnvResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{28}
}

func (x *EnvResult) GetEnv() map[string]string {
	if x != nil {
		return x.Env
	}
	return nil
}

// StreamRead reads one regular file in parts. The answers: ReadOpened, each Part, and ReadEnd, the last
// frame; or Error at any point, which is then the last frame.
//
// The flow is a credit window. The guest agent sends no more bytes in all than `window` and each Credit
// gave. It reads one byte ahead while it has no credit, so ReadEnd comes as soon as the file ends.
type StreamRead struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The file beneath it.
	Path *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	// The most bytes: 0 or more. A file that is longer at the open is ETOOLARGE in the place of ReadOpened. A
	// file that grows past it is ETOOLARGE in the place of the part that would pass it.
	Max *uint64 `protobuf:"varint,3,opt,name=max" json:"max,omitempty"`
	// The first credit in bytes, at most 1 GiB. 0: nothing is sent before a Credit.
	Window        *uint32 `protobuf:"varint,4,opt,name=window" json:"window,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *StreamRead) Reset() {
	*x = StreamRead{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[29]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *StreamRead) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*StreamRead) ProtoMessage() {}

func (x *StreamRead) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[29]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use StreamRead.ProtoReflect.Descriptor instead.
func (*StreamRead) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{29}
}

func (x *StreamRead) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *StreamRead) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *StreamRead) GetMax() uint64 {
	if x != nil && x.Max != nil {
		return *x.Max
	}
	return 0
}

func (x *StreamRead) GetWindow() uint32 {
	if x != nil && x.Window != nil {
		return *x.Window
	}
	return 0
}

// Credit lets a StreamRead send more bytes.
type Credit struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How many more: 1 to 1 GiB.
	Bytes         *uint32 `protobuf:"varint,1,opt,name=bytes" json:"bytes,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Credit) Reset() {
	*x = Credit{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[30]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Credit) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Credit) ProtoMessage() {}

func (x *Credit) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[30]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Credit.ProtoReflect.Descriptor instead.
func (*Credit) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{30}
}

func (x *Credit) GetBytes() uint32 {
	if x != nil && x.Bytes != nil {
		return *x.Bytes
	}
	return 0
}

// ReadOpened is the first answer of a StreamRead.
type ReadOpened struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The size of the file at the open, at most the `max` of the StreamRead.
	Size *uint64 `protobuf:"varint,1,opt,name=size" json:"size,omitempty"`
	// How many names the file has: 1 or more, or 0 for a file that was removed since its open. The peer
	// judges a file with more than one name.
	Links         *uint64 `protobuf:"varint,2,opt,name=links" json:"links,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ReadOpened) Reset() {
	*x = ReadOpened{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[31]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ReadOpened) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ReadOpened) ProtoMessage() {}

func (x *ReadOpened) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[31]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ReadOpened.ProtoReflect.Descriptor instead.
func (*ReadOpened) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{31}
}

func (x *ReadOpened) GetSize() uint64 {
	if x != nil && x.Size != nil {
		return *x.Size
	}
	return 0
}

func (x *ReadOpened) GetLinks() uint64 {
	if x != nil && x.Links != nil {
		return *x.Links
	}
	return 0
}

// Part is the next bytes of a StreamRead.
type Part struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The bytes: 1 to 64 KiB, and never more than the credit that is left.
	Data          []byte `protobuf:"bytes,1,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Part) Reset() {
	*x = Part{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[32]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Part) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Part) ProtoMessage() {}

func (x *Part) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[32]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Part.ProtoReflect.Descriptor instead.
func (*Part) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{32}
}

func (x *Part) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// ReadEnd is the last frame of a StreamRead that reached the end of its file.
type ReadEnd struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How many bytes the parts held in all. The peer compares it with its own count.
	Total         *uint64 `protobuf:"varint,1,opt,name=total" json:"total,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *ReadEnd) Reset() {
	*x = ReadEnd{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[33]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *ReadEnd) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*ReadEnd) ProtoMessage() {}

func (x *ReadEnd) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[33]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use ReadEnd.ProtoReflect.Descriptor instead.
func (*ReadEnd) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{33}
}

func (x *ReadEnd) GetTotal() uint64 {
	if x != nil && x.Total != nil {
		return *x.Total
	}
	return 0
}

// StreamWrite makes one new file and writes it in parts, in a folder that is there. A name that is there,
// also a link, is EEXIST. The answers: WriteOpened, one Wrote for each Chunk, and WriteEnd, the last frame,
// after a Close; or Error at any point, which is then the last frame. A StreamWrite that ends in any way but
// WriteEnd removes the file that it made.
type StreamWrite struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The file beneath it.
	Path *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	// The mode of the file, 1 to 0777 (octal), before the umask.
	Mode          *uint32 `protobuf:"varint,3,opt,name=mode" json:"mode,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *StreamWrite) Reset() {
	*x = StreamWrite{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[34]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *StreamWrite) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*StreamWrite) ProtoMessage() {}

func (x *StreamWrite) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[34]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use StreamWrite.ProtoReflect.Descriptor instead.
func (*StreamWrite) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{34}
}

func (x *StreamWrite) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *StreamWrite) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *StreamWrite) GetMode() uint32 {
	if x != nil && x.Mode != nil {
		return *x.Mode
	}
	return 0
}

// Chunk is the next bytes of a StreamWrite. At most 64 chunks may wait to be written: one more is EINVAL,
// because the peer sends only a window ahead of the counts of Wrote. So is a chunk after the Close.
type Chunk struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The bytes: 1 to 1 MiB.
	Data          []byte `protobuf:"bytes,1,opt,name=data" json:"data,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Chunk) Reset() {
	*x = Chunk{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[35]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Chunk) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Chunk) ProtoMessage() {}

func (x *Chunk) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[35]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Chunk.ProtoReflect.Descriptor instead.
func (*Chunk) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{35}
}

func (x *Chunk) GetData() []byte {
	if x != nil {
		return x.Data
	}
	return nil
}

// Close ends a StreamWrite and keeps its file. A second one does nothing.
type Close struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Close) Reset() {
	*x = Close{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[36]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Close) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Close) ProtoMessage() {}

func (x *Close) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[36]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Close.ProtoReflect.Descriptor instead.
func (*Close) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{36}
}

// Cancel ends a StreamRead or a StreamWrite now, with Error and the code ECANCELED.
type Cancel struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Cancel) Reset() {
	*x = Cancel{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[37]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Cancel) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Cancel) ProtoMessage() {}

func (x *Cancel) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[37]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Cancel.ProtoReflect.Descriptor instead.
func (*Cancel) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{37}
}

// WriteOpened says that a StreamWrite made its file.
type WriteOpened struct {
	state         protoimpl.MessageState `protogen:"open.v1"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *WriteOpened) Reset() {
	*x = WriteOpened{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[38]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *WriteOpened) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*WriteOpened) ProtoMessage() {}

func (x *WriteOpened) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[38]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use WriteOpened.ProtoReflect.Descriptor instead.
func (*WriteOpened) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{38}
}

// Wrote says that one Chunk of a StreamWrite is written whole.
type Wrote struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How many bytes are written in all: 1 or more, because no Chunk is empty.
	Total         *uint64 `protobuf:"varint,1,opt,name=total" json:"total,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Wrote) Reset() {
	*x = Wrote{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[39]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Wrote) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Wrote) ProtoMessage() {}

func (x *Wrote) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[39]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Wrote.ProtoReflect.Descriptor instead.
func (*Wrote) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{39}
}

func (x *Wrote) GetTotal() uint64 {
	if x != nil && x.Total != nil {
		return *x.Total
	}
	return 0
}

// WriteEnd is the last frame of a StreamWrite: its file is closed and kept.
type WriteEnd struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How many bytes the file got in all. The peer compares it with its own count.
	Total         *uint64 `protobuf:"varint,1,opt,name=total" json:"total,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *WriteEnd) Reset() {
	*x = WriteEnd{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[40]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *WriteEnd) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*WriteEnd) ProtoMessage() {}

func (x *WriteEnd) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[40]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use WriteEnd.ProtoReflect.Descriptor instead.
func (*WriteEnd) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{40}
}

func (x *WriteEnd) GetTotal() uint64 {
	if x != nil && x.Total != nil {
		return *x.Total
	}
	return 0
}

// Mkdir makes a folder and each missing folder above it. Each part that is there must be a folder. The
// answer: Done or Error.
type Mkdir struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The folder beneath it.
	Path          *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Mkdir) Reset() {
	*x = Mkdir{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[41]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Mkdir) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Mkdir) ProtoMessage() {}

func (x *Mkdir) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[41]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Mkdir.ProtoReflect.Descriptor instead.
func (*Mkdir) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{41}
}

func (x *Mkdir) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *Mkdir) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

// Rename moves one name. A link moves as a link. The answer: Done or Error.
type Rename struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root of both paths.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The name that is there.
	From *string `protobuf:"bytes,2,opt,name=from" json:"from,omitempty"`
	// The name that it gets.
	To *string `protobuf:"bytes,3,opt,name=to" json:"to,omitempty"`
	// What becomes of a name that is at `to`.
	IfThere       *IfThere `protobuf:"varint,4,opt,name=if_there,json=ifThere,enum=jr2.guest.v1.IfThere" json:"if_there,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Rename) Reset() {
	*x = Rename{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[42]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Rename) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Rename) ProtoMessage() {}

func (x *Rename) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[42]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Rename.ProtoReflect.Descriptor instead.
func (*Rename) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{42}
}

func (x *Rename) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *Rename) GetFrom() string {
	if x != nil && x.From != nil {
		return *x.From
	}
	return ""
}

func (x *Rename) GetTo() string {
	if x != nil && x.To != nil {
		return *x.To
	}
	return ""
}

func (x *Rename) GetIfThere() IfThere {
	if x != nil && x.IfThere != nil {
		return *x.IfThere
	}
	return IfThere_IF_THERE_UNSPECIFIED
}

// Remove removes a file, a link, or a folder with all that it holds, to a depth of 256. It follows no link
// and crosses no mount. The answer: RemoveResult or Error.
type Remove struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The name beneath it.
	Path *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	// The most names to remove in this call: 1 or more. So no call waits on a whole tree.
	Max           *uint32 `protobuf:"varint,3,opt,name=max" json:"max,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *Remove) Reset() {
	*x = Remove{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[43]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *Remove) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*Remove) ProtoMessage() {}

func (x *Remove) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[43]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use Remove.ProtoReflect.Descriptor instead.
func (*Remove) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{43}
}

func (x *Remove) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *Remove) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *Remove) GetMax() uint32 {
	if x != nil && x.Max != nil {
		return *x.Max
	}
	return 0
}

// RemoveResult is the last frame of a Remove.
type RemoveResult struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// What the Remove left.
	Removed       *Removed `protobuf:"varint,1,opt,name=removed,enum=jr2.guest.v1.Removed" json:"removed,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *RemoveResult) Reset() {
	*x = RemoveResult{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[44]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *RemoveResult) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*RemoveResult) ProtoMessage() {}

func (x *RemoveResult) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[44]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use RemoveResult.ProtoReflect.Descriptor instead.
func (*RemoveResult) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{44}
}

func (x *RemoveResult) GetRemoved() Removed {
	if x != nil && x.Removed != nil {
		return *x.Removed
	}
	return Removed_REMOVED_UNSPECIFIED
}

// DefaultAcl sets the default ACL `u::rwx,g::rwx,o::r-x` on a folder (ADR-0005). A file system with no POSIX
// ACL is ENOTSUP. The answer: Done or Error.
type DefaultAcl struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The folder beneath it.
	Path          *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *DefaultAcl) Reset() {
	*x = DefaultAcl{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[45]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *DefaultAcl) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*DefaultAcl) ProtoMessage() {}

func (x *DefaultAcl) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[45]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use DefaultAcl.ProtoReflect.Descriptor instead.
func (*DefaultAcl) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{45}
}

func (x *DefaultAcl) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *DefaultAcl) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

// FillFile makes one new file of `files` of a command: one of the form `{ to, text }`, whose text the author wrote
// and which can hold secrets (ADR-0068). The text comes in parts, and a secret is a name and never a value. The guest
// agent reads each value from the pod's secret files, as for `value_of` of a SecretRef, and writes the parts one after
// the other with nothing between them. The file has the mode 0644, whatever the umask is. The folder of the file is
// there, and a name that is there, also a link, is EEXIST. A FillFile that fails leaves no file. EINVAL where the pod
// is not a Command pod, and when the parts hold more than 1 MiB of literal text in all. The answer: Done or Error. No
// answer says the size or a hash of the file, and no Error holds a value, because each one tells something about a
// secret.
// A `from` file of a command needs no request of its own. The Effector reads it from the Sandbox's guest agent with a
// StreamRead, where ReadOpened gives the count of its hard links, and writes it here with a StreamWrite of the mode
// 0644. It makes the sha256 of the bytes on the way and compares it before it sends a Spawn.
type FillFile struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The root of the path: the folder that the guest agent's peer made for the files of the command.
	Root *string `protobuf:"bytes,1,opt,name=root" json:"root,omitempty"`
	// The file, beneath the root: the `to` of the entry.
	Path *string `protobuf:"bytes,2,opt,name=path" json:"path,omitempty"`
	// The text, in its order. None makes an empty file.
	Parts         []*FillPart `protobuf:"bytes,3,rep,name=parts" json:"parts,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *FillFile) Reset() {
	*x = FillFile{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[46]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *FillFile) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*FillFile) ProtoMessage() {}

func (x *FillFile) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[46]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use FillFile.ProtoReflect.Descriptor instead.
func (*FillFile) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{46}
}

func (x *FillFile) GetRoot() string {
	if x != nil && x.Root != nil {
		return *x.Root
	}
	return ""
}

func (x *FillFile) GetPath() string {
	if x != nil && x.Path != nil {
		return *x.Path
	}
	return ""
}

func (x *FillFile) GetParts() []*FillPart {
	if x != nil {
		return x.Parts
	}
	return nil
}

// FillPart is one part of the text of a FillFile.
type FillPart struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// What the part is.
	//
	// Types that are valid to be assigned to Part:
	//
	//	*FillPart_Text
	//	*FillPart_Secret
	Part          isFillPart_Part `protobuf_oneof:"part"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *FillPart) Reset() {
	*x = FillPart{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[47]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *FillPart) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*FillPart) ProtoMessage() {}

func (x *FillPart) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[47]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use FillPart.ProtoReflect.Descriptor instead.
func (*FillPart) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{47}
}

func (x *FillPart) GetPart() isFillPart_Part {
	if x != nil {
		return x.Part
	}
	return nil
}

func (x *FillPart) GetText() string {
	if x != nil {
		if x, ok := x.Part.(*FillPart_Text); ok {
			return x.Text
		}
	}
	return ""
}

func (x *FillPart) GetSecret() string {
	if x != nil {
		if x, ok := x.Part.(*FillPart_Secret); ok {
			return x.Secret
		}
	}
	return ""
}

type isFillPart_Part interface {
	isFillPart_Part()
}

type FillPart_Text struct {
	// Literal text of the author.
	Text string `protobuf:"bytes,1,opt,name=text,oneof"`
}

type FillPart_Secret struct {
	// The value of the secret of this name, with one newline at its end taken off. A secret that is not there is
	// ENOENT.
	Secret string `protobuf:"bytes,2,opt,name=secret,oneof"`
}

func (*FillPart_Text) isFillPart_Part() {}

func (*FillPart_Secret) isFillPart_Part() {}

// MemoryKill says that processes of the Sandbox were killed for memory. The guest agent sends a kill of its
// guard before it ends the processes, so that kill comes before their Exit. While no connection is open, the
// guest agent keeps a bounded list of kills, and it sends them after the next Hello.
type MemoryKill struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The memory limit of the container, in bytes: 1 to 1 PiB.
	LimitBytes *uint64 `protobuf:"varint,1,opt,name=limit_bytes,json=limitBytes" json:"limit_bytes,omitempty"`
	// How long the kill waited in the guest agent, in milliseconds. 0: it was sent at once.
	AgeMs *uint64 `protobuf:"varint,2,opt,name=age_ms,json=ageMs" json:"age_ms,omitempty"`
	// How many older kills the guest agent dropped since its last event. 0: none.
	Dropped *uint32 `protobuf:"varint,3,opt,name=dropped" json:"dropped,omitempty"`
	// Who killed.
	//
	// Types that are valid to be assigned to By:
	//
	//	*MemoryKill_Guard
	//	*MemoryKill_Kernel
	By            isMemoryKill_By `protobuf_oneof:"by"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *MemoryKill) Reset() {
	*x = MemoryKill{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[48]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *MemoryKill) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*MemoryKill) ProtoMessage() {}

func (x *MemoryKill) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[48]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use MemoryKill.ProtoReflect.Descriptor instead.
func (*MemoryKill) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{48}
}

func (x *MemoryKill) GetLimitBytes() uint64 {
	if x != nil && x.LimitBytes != nil {
		return *x.LimitBytes
	}
	return 0
}

func (x *MemoryKill) GetAgeMs() uint64 {
	if x != nil && x.AgeMs != nil {
		return *x.AgeMs
	}
	return 0
}

func (x *MemoryKill) GetDropped() uint32 {
	if x != nil && x.Dropped != nil {
		return *x.Dropped
	}
	return 0
}

func (x *MemoryKill) GetBy() isMemoryKill_By {
	if x != nil {
		return x.By
	}
	return nil
}

func (x *MemoryKill) GetGuard() *GuardKill {
	if x != nil {
		if x, ok := x.By.(*MemoryKill_Guard); ok {
			return x.Guard
		}
	}
	return nil
}

func (x *MemoryKill) GetKernel() *KernelKill {
	if x != nil {
		if x, ok := x.By.(*MemoryKill_Kernel); ok {
			return x.Kernel
		}
	}
	return nil
}

type isMemoryKill_By interface {
	isMemoryKill_By()
}

type MemoryKill_Guard struct {
	// The guest agent's memory guard.
	Guard *GuardKill `protobuf:"bytes,4,opt,name=guard,oneof"`
}

type MemoryKill_Kernel struct {
	// The kernel: a kill that the guard did not prevent.
	Kernel *KernelKill `protobuf:"bytes,5,opt,name=kernel,oneof"`
}

func (*MemoryKill_Guard) isMemoryKill_By() {}

func (*MemoryKill_Kernel) isMemoryKill_By() {}

// GuardKill is a kill of the memory guard.
type GuardKill struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The memory use that the guard acted on, in bytes: 1 to 1 PiB.
	PeakBytes *uint64 `protobuf:"varint,1,opt,name=peak_bytes,json=peakBytes" json:"peak_bytes,omitempty"`
	// The killed processes that held the most memory, the largest first: at most 5. Empty: the guard could
	// read none. A peer that finds a wrong value here drops the list and keeps the kill, because no name of a
	// process may hide a kill.
	Top           []*KilledProcess `protobuf:"bytes,2,rep,name=top" json:"top,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *GuardKill) Reset() {
	*x = GuardKill{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[49]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *GuardKill) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*GuardKill) ProtoMessage() {}

func (x *GuardKill) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[49]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use GuardKill.ProtoReflect.Descriptor instead.
func (*GuardKill) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{49}
}

func (x *GuardKill) GetPeakBytes() uint64 {
	if x != nil && x.PeakBytes != nil {
		return *x.PeakBytes
	}
	return 0
}

func (x *GuardKill) GetTop() []*KilledProcess {
	if x != nil {
		return x.Top
	}
	return nil
}

// KilledProcess is one process that the memory guard killed.
type KilledProcess struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The name of the process: at most 64 bytes, also as JSON text, because the Harness gives it to the Orchestrator
	// in JSON and bounds that answer (ADR-0062). Workspace code chooses it.
	Name *string `protobuf:"bytes,1,opt,name=name" json:"name,omitempty"`
	// The memory that it held, in bytes: at most 1 PiB.
	Bytes         *uint64 `protobuf:"varint,2,opt,name=bytes" json:"bytes,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *KilledProcess) Reset() {
	*x = KilledProcess{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[50]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *KilledProcess) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*KilledProcess) ProtoMessage() {}

func (x *KilledProcess) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[50]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use KilledProcess.ProtoReflect.Descriptor instead.
func (*KilledProcess) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{50}
}

func (x *KilledProcess) GetName() string {
	if x != nil && x.Name != nil {
		return *x.Name
	}
	return ""
}

func (x *KilledProcess) GetBytes() uint64 {
	if x != nil && x.Bytes != nil {
		return *x.Bytes
	}
	return 0
}

// KernelKill is a kill of the kernel. The kernel's count names no process.
type KernelKill struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// How many processes were killed: 1 to 999.
	Processes *uint32 `protobuf:"varint,1,opt,name=processes" json:"processes,omitempty"`
	// Which limit was passed.
	Cause         *KillCause `protobuf:"varint,2,opt,name=cause,enum=jr2.guest.v1.KillCause" json:"cause,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *KernelKill) Reset() {
	*x = KernelKill{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[51]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *KernelKill) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*KernelKill) ProtoMessage() {}

func (x *KernelKill) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[51]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use KernelKill.ProtoReflect.Descriptor instead.
func (*KernelKill) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{51}
}

func (x *KernelKill) GetProcesses() uint32 {
	if x != nil && x.Processes != nil {
		return *x.Processes
	}
	return 0
}

func (x *KernelKill) GetCause() KillCause {
	if x != nil && x.Cause != nil {
		return *x.Cause
	}
	return KillCause_KILL_CAUSE_UNSPECIFIED
}

// MemoryPeak is the largest memory use that the guard read since its start. It comes once after each Hello,
// when the guard has read one, and then as the peak goes up, at most once a second. It never goes down. A
// peer drops a MemoryPeak with a value outside its bounds, and the connection goes on.
type MemoryPeak struct {
	state protoimpl.MessageState `protogen:"open.v1"`
	// The peak in bytes: 1 to 1 PiB.
	PeakBytes *uint64 `protobuf:"varint,1,opt,name=peak_bytes,json=peakBytes" json:"peak_bytes,omitempty"`
	// The memory limit of the container in bytes. 0: the guard could not read it.
	LimitBytes    *uint64 `protobuf:"varint,2,opt,name=limit_bytes,json=limitBytes" json:"limit_bytes,omitempty"`
	unknownFields protoimpl.UnknownFields
	sizeCache     protoimpl.SizeCache
}

func (x *MemoryPeak) Reset() {
	*x = MemoryPeak{}
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[52]
	ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
	ms.StoreMessageInfo(mi)
}

func (x *MemoryPeak) String() string {
	return protoimpl.X.MessageStringOf(x)
}

func (*MemoryPeak) ProtoMessage() {}

func (x *MemoryPeak) ProtoReflect() protoreflect.Message {
	mi := &file_jr2_guest_v1_guest_proto_msgTypes[52]
	if x != nil {
		ms := protoimpl.X.MessageStateOf(protoimpl.Pointer(x))
		if ms.LoadMessageInfo() == nil {
			ms.StoreMessageInfo(mi)
		}
		return ms
	}
	return mi.MessageOf(x)
}

// Deprecated: Use MemoryPeak.ProtoReflect.Descriptor instead.
func (*MemoryPeak) Descriptor() ([]byte, []int) {
	return file_jr2_guest_v1_guest_proto_rawDescGZIP(), []int{52}
}

func (x *MemoryPeak) GetPeakBytes() uint64 {
	if x != nil && x.PeakBytes != nil {
		return *x.PeakBytes
	}
	return 0
}

func (x *MemoryPeak) GetLimitBytes() uint64 {
	if x != nil && x.LimitBytes != nil {
		return *x.LimitBytes
	}
	return 0
}

var File_jr2_guest_v1_guest_proto protoreflect.FileDescriptor

const file_jr2_guest_v1_guest_proto_rawDesc = "" +
	"\n" +
	"\x18jr2/guest/v1/guest.proto\x12\fjr2.guest.v1\x1a\x18jr2/guest/v1/limit.proto\"\xc2\t\n" +
	"\aToGuest\x12 \n" +
	"\x04call\x18\x01 \x01(\rB\fº\x18\b\b\x01\x10\xff\xff\xff\xff\x0fR\x04call\x12+\n" +
	"\x05spawn\x18\x02 \x01(\v2\x13.jr2.guest.v1.SpawnH\x00R\x05spawn\x12+\n" +
	"\x05stdin\x18\x03 \x01(\v2\x13.jr2.guest.v1.StdinH\x00R\x05stdin\x125\n" +
	"\tstdin_end\x18\x04 \x01(\v2\x16.jr2.guest.v1.StdinEndH\x00R\bstdinEnd\x12.\n" +
	"\x06signal\x18\x05 \x01(\v2\x14.jr2.guest.v1.SignalH\x00R\x06signal\x12+\n" +
	"\x05pause\x18\x06 \x01(\v2\x13.jr2.guest.v1.PauseH\x00R\x05pause\x12.\n" +
	"\x06resume\x18\a \x01(\v2\x14.jr2.guest.v1.ResumeH\x00R\x06resume\x12(\n" +
	"\x04read\x18\b \x01(\v2\x12.jr2.guest.v1.ReadH\x00R\x04read\x12+\n" +
	"\x05write\x18\t \x01(\v2\x13.jr2.guest.v1.WriteH\x00R\x05write\x12(\n" +
	"\x04stat\x18\n" +
	" \x01(\v2\x12.jr2.guest.v1.StatH\x00R\x04stat\x12+\n" +
	"\x05lstat\x18\v \x01(\v2\x13.jr2.guest.v1.LstatH\x00R\x05lstat\x121\n" +
	"\areaddir\x18\f \x01(\v2\x15.jr2.guest.v1.ReaddirH\x00R\areaddir\x12.\n" +
	"\x06unlink\x18\r \x01(\v2\x14.jr2.guest.v1.UnlinkH\x00R\x06unlink\x12%\n" +
	"\x03env\x18\x0e \x01(\v2\x11.jr2.guest.v1.EnvH\x00R\x03env\x12;\n" +
	"\vstream_read\x18\x0f \x01(\v2\x18.jr2.guest.v1.StreamReadH\x00R\n" +
	"streamRead\x12.\n" +
	"\x06credit\x18\x10 \x01(\v2\x14.jr2.guest.v1.CreditH\x00R\x06credit\x12>\n" +
	"\fstream_write\x18\x11 \x01(\v2\x19.jr2.guest.v1.StreamWriteH\x00R\vstreamWrite\x12+\n" +
	"\x05chunk\x18\x12 \x01(\v2\x13.jr2.guest.v1.ChunkH\x00R\x05chunk\x12+\n" +
	"\x05close\x18\x13 \x01(\v2\x13.jr2.guest.v1.CloseH\x00R\x05close\x12.\n" +
	"\x06cancel\x18\x14 \x01(\v2\x14.jr2.guest.v1.CancelH\x00R\x06cancel\x12+\n" +
	"\x05mkdir\x18\x15 \x01(\v2\x13.jr2.guest.v1.MkdirH\x00R\x05mkdir\x12.\n" +
	"\x06rename\x18\x16 \x01(\v2\x14.jr2.guest.v1.RenameH\x00R\x06rename\x12.\n" +
	"\x06remove\x18\x17 \x01(\v2\x14.jr2.guest.v1.RemoveH\x00R\x06remove\x12;\n" +
	"\vdefault_acl\x18\x18 \x01(\v2\x18.jr2.guest.v1.DefaultAclH\x00R\n" +
	"defaultAcl\x125\n" +
	"\tfill_file\x18\x19 \x01(\v2\x16.jr2.guest.v1.FillFileH\x00R\bfillFileB\a\n" +
	"\x05frame\"\xfd\b\n" +
	"\tFromGuest\x12 \n" +
	"\x04call\x18\x01 \x01(\rB\fº\x18\b\b\x00\x10\xff\xff\xff\xff\x0fR\x04call\x12+\n" +
	"\x05hello\x18\x02 \x01(\v2\x13.jr2.guest.v1.HelloH\x00R\x05hello\x12+\n" +
	"\x05error\x18\x03 \x01(\v2\x13.jr2.guest.v1.ErrorH\x00R\x05error\x12(\n" +
	"\x04done\x18\x04 \x01(\v2\x12.jr2.guest.v1.DoneH\x00R\x04done\x121\n" +
	"\astarted\x18\x05 \x01(\v2\x15.jr2.guest.v1.StartedH\x00R\astarted\x12.\n" +
	"\x06output\x18\x06 \x01(\v2\x14.jr2.guest.v1.OutputH\x00R\x06output\x12(\n" +
	"\x04exit\x18\a \x01(\v2\x12.jr2.guest.v1.ExitH\x00R\x04exit\x12;\n" +
	"\vread_result\x18\b \x01(\v2\x18.jr2.guest.v1.ReadResultH\x00R\n" +
	"readResult\x12;\n" +
	"\vstat_result\x18\t \x01(\v2\x18.jr2.guest.v1.StatResultH\x00R\n" +
	"statResult\x12>\n" +
	"\flstat_result\x18\n" +
	" \x01(\v2\x19.jr2.guest.v1.LstatResultH\x00R\vlstatResult\x12D\n" +
	"\x0ereaddir_result\x18\v \x01(\v2\x1b.jr2.guest.v1.ReaddirResultH\x00R\rreaddirResult\x128\n" +
	"\n" +
	"env_result\x18\f \x01(\v2\x17.jr2.guest.v1.EnvResultH\x00R\tenvResult\x12;\n" +
	"\vread_opened\x18\r \x01(\v2\x18.jr2.guest.v1.ReadOpenedH\x00R\n" +
	"readOpened\x12(\n" +
	"\x04part\x18\x0e \x01(\v2\x12.jr2.guest.v1.PartH\x00R\x04part\x122\n" +
	"\bread_end\x18\x0f \x01(\v2\x15.jr2.guest.v1.ReadEndH\x00R\areadEnd\x12>\n" +
	"\fwrite_opened\x18\x10 \x01(\v2\x19.jr2.guest.v1.WriteOpenedH\x00R\vwriteOpened\x12+\n" +
	"\x05wrote\x18\x11 \x01(\v2\x13.jr2.guest.v1.WroteH\x00R\x05wrote\x125\n" +
	"\twrite_end\x18\x12 \x01(\v2\x16.jr2.guest.v1.WriteEndH\x00R\bwriteEnd\x12A\n" +
	"\rremove_result\x18\x13 \x01(\v2\x1a.jr2.guest.v1.RemoveResultH\x00R\fremoveResult\x12;\n" +
	"\vmemory_kill\x18\x14 \x01(\v2\x18.jr2.guest.v1.MemoryKillH\x00R\n" +
	"memoryKill\x12;\n" +
	"\vmemory_peak\x18\x15 \x01(\v2\x18.jr2.guest.v1.MemoryPeakH\x00R\n" +
	"memoryPeakB\a\n" +
	"\x05frame\"*\n" +
	"\x05Hello\x12!\n" +
	"\x05value\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \xc8\x010\x01R\x05value\"K\n" +
	"\x05Error\x12\x1e\n" +
	"\x04code\x18\x01 \x01(\tB\n" +
	"º\x18\x06\x18\x02 \x150\aR\x04code\x12\"\n" +
	"\amessage\x18\x02 \x01(\tB\bº\x18\x04 \x80\x80\x04R\amessage\"\x06\n" +
	"\x04Done\"\x98\x05\n" +
	"\x05Spawn\x12\"\n" +
	"\x04argv\x18\x01 \x03(\tB\x0eº\x18\n" +
	" \x80\x80@(\x80\x80@0\x01R\x04argv\x12H\n" +
	"\x03env\x18\x02 \x03(\v2\x1c.jr2.guest.v1.Spawn.EnvEntryB\x18º\x18\x14 \x80\x80@(\x80\x80\x040\x01:\b\x18\x01 \x80\x80@0\x06R\x03env\x12 \n" +
	"\x03cwd\x18\x03 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02H\x00R\x03cwd\x12-\n" +
	"\vcwd_no_link\x18\n" +
	" \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03H\x00R\tcwdNoLink\x12\x14\n" +
	"\x05stdin\x18\x04 \x01(\bR\x05stdin\x12*\n" +
	"\x06at_end\x18\x05 \x01(\x0e2\x13.jr2.guest.v1.AtEndR\x05atEnd\x128\n" +
	"\room_score_adj\x18\x06 \x01(\x05B\x12º\x18\x0e\b\x98\xf8\xff\xff\xff\xff\xff\xff\xff\x01\x10\xe8\aH\x01R\voomScoreAdj\x128\n" +
	"\voom_inherit\x18\t \x01(\v2\x15.jr2.guest.v1.InheritH\x01R\n" +
	"oomInherit\x12#\n" +
	"\rguest_harness\x18\a \x01(\bR\fguestHarness\x12U\n" +
	"\n" +
	"secret_env\x18\b \x03(\v2\".jr2.guest.v1.Spawn.SecretEnvEntryB\x12º\x18\x0e(\x80\x80\x04:\b\x18\x01 \x80\x80@0\x06R\tsecretEnv\x1a6\n" +
	"\bEnvEntry\x12\x10\n" +
	"\x03key\x18\x01 \x01(\tR\x03key\x12\x14\n" +
	"\x05value\x18\x02 \x01(\tR\x05value:\x028\x01\x1aU\n" +
	"\x0eSecretEnvEntry\x12\x10\n" +
	"\x03key\x18\x01 \x01(\tR\x03key\x12-\n" +
	"\x05value\x18\x02 \x01(\v2\x17.jr2.guest.v1.SecretRefR\x05value:\x028\x01B\b\n" +
	"\x06folderB\x05\n" +
	"\x03oom\"\t\n" +
	"\aInherit\"e\n" +
	"\tSecretRef\x12(\n" +
	"\bvalue_of\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \xfd\x010\tH\x00R\avalueOf\x12&\n" +
	"\apath_of\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \xfd\x010\tH\x00R\x06pathOfB\x06\n" +
	"\x04give\"%\n" +
	"\x05Stdin\x12\x1c\n" +
	"\x04data\x18\x01 \x01(\fB\bº\x18\x04 \x80\x80@R\x04data\"\n" +
	"\n" +
	"\bStdinEnd\"(\n" +
	"\x06Signal\x12\x1e\n" +
	"\x04name\x18\x01 \x01(\tB\n" +
	"º\x18\x06\x18\x04 \r0\bR\x04name\"\a\n" +
	"\x05Pause\"\b\n" +
	"\x06Resume\")\n" +
	"\aStarted\x12\x1e\n" +
	"\x03pid\x18\x01 \x01(\rB\fº\x18\b\b\x02\x10\xff\xff\xff\xff\x0fR\x03pid\"\\\n" +
	"\x06Output\x122\n" +
	"\x06stream\x18\x01 \x01(\x0e2\x1a.jr2.guest.v1.OutputStreamR\x06stream\x12\x1e\n" +
	"\x04data\x18\x02 \x01(\fB\n" +
	"º\x18\x06\x18\x01 \x80\x80\x04R\x04data\"\x8b\x01\n" +
	"\x04Exit\x12\x1f\n" +
	"\x04code\x18\x01 \x01(\rB\tº\x18\x05\b\x00\x10\xff\x01H\x00R\x04code\x12$\n" +
	"\x06signal\x18\x02 \x01(\tB\n" +
	"º\x18\x06\x18\x04 \r0\bH\x00R\x06signal\x125\n" +
	"\aunknown\x18\x03 \x01(\v2\x19.jr2.guest.v1.ExitUnknownH\x00R\aunknownB\x05\n" +
	"\x03end\"\r\n" +
	"\vExitUnknown\"K\n" +
	"\x04Read\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\x12!\n" +
	"\x03max\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x03max\"+\n" +
	"\n" +
	"ReadResult\x12\x1d\n" +
	"\x04data\x18\x01 \x01(\fB\tº\x18\x05 \x80\x80\xc0\x1fR\x04data\"H\n" +
	"\x05Write\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\x12\x1d\n" +
	"\x04data\x18\x02 \x01(\fB\tº\x18\x05 \x80\x80\xc0\x1fR\x04data\"(\n" +
	"\x04Stat\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\"\xbb\x01\n" +
	"\n" +
	"StatResult\x12*\n" +
	"\x04kind\x18\x01 \x01(\x0e2\x16.jr2.guest.v1.StatKindR\x04kind\x12#\n" +
	"\x04size\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x04size\x123\n" +
	"\bmtime_ms\x18\x03 \x01(\x03B\x18º\x18\x14\b\x81\x80\x80\x80\x80\x80\x80\xf0\xff\x01\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\amtimeMs\x12'\n" +
	"\brealpath\x18\x04 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x02R\brealpath\")\n" +
	"\x05Lstat\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\"\xb6\x01\n" +
	"\vLstatResult\x12*\n" +
	"\x04kind\x18\x01 \x01(\x0e2\x16.jr2.guest.v1.FileKindR\x04kind\x12#\n" +
	"\x04size\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x04size\x123\n" +
	"\bmtime_ms\x18\x03 \x01(\x03B\x18º\x18\x14\b\x81\x80\x80\x80\x80\x80\x80\xf0\xff\x01\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\amtimeMs\x12!\n" +
	"\x06target\x18\x04 \x01(\tB\tº\x18\x05 \x80`0\x01R\x06target\"I\n" +
	"\aReaddir\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\x12\x1c\n" +
	"\x03max\x18\x02 \x01(\rB\n" +
	"º\x18\x06\b\x00\x10\xa1\x8d\x06R\x03max\"6\n" +
	"\rReaddirResult\x12%\n" +
	"\x05names\x18\x01 \x03(\tB\x0fº\x18\v\x18\x01 \xff\x01(\xa1\x8d\x060\x05R\x05names\"*\n" +
	"\x06Unlink\x12 \n" +
	"\x04path\x18\x01 \x01(\tB\fº\x18\b\x18\x01 \x80\x80\x040\x02R\x04path\"\x05\n" +
	"\x03Env\"\x8f\x01\n" +
	"\tEnvResult\x12J\n" +
	"\x03env\x18\x01 \x03(\v2 .jr2.guest.v1.EnvResult.EnvEntryB\x16º\x18\x12 \x80\x80\b(\x80 0\x01:\a\x18\x01 \x80\b0\x06R\x03env\x1a6\n" +
	"\bEnvEntry\x12\x10\n" +
	"\x03key\x18\x01 \x01(\tR\x03key\x12\x14\n" +
	"\x05value\x18\x02 \x01(\tR\x05value:\x028\x01\"\x97\x01\n" +
	"\n" +
	"StreamRead\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\x12!\n" +
	"\x03max\x18\x03 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x03max\x12$\n" +
	"\x06window\x18\x04 \x01(\rB\fº\x18\b\b\x00\x10\x80\x80\x80\x80\x04R\x06window\",\n" +
	"\x06Credit\x12\"\n" +
	"\x05bytes\x18\x01 \x01(\rB\fº\x18\b\b\x01\x10\x80\x80\x80\x80\x04R\x05bytes\"X\n" +
	"\n" +
	"ReadOpened\x12#\n" +
	"\x04size\x18\x01 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x04size\x12%\n" +
	"\x05links\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x05links\"&\n" +
	"\x04Part\x12\x1e\n" +
	"\x04data\x18\x01 \x01(\fB\n" +
	"º\x18\x06\x18\x01 \x80\x80\x04R\x04data\"0\n" +
	"\aReadEnd\x12%\n" +
	"\x05total\x18\x01 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x05total\"n\n" +
	"\vStreamWrite\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\x12\x1d\n" +
	"\x04mode\x18\x03 \x01(\rB\tº\x18\x05\b\x01\x10\xff\x03R\x04mode\"'\n" +
	"\x05Chunk\x12\x1e\n" +
	"\x04data\x18\x01 \x01(\fB\n" +
	"º\x18\x06\x18\x01 \x80\x80@R\x04data\"\a\n" +
	"\x05Close\"\b\n" +
	"\x06Cancel\"\r\n" +
	"\vWriteOpened\".\n" +
	"\x05Wrote\x12%\n" +
	"\x05total\x18\x01 \x01(\x04B\x0fº\x18\v\b\x01\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x05total\"1\n" +
	"\bWriteEnd\x12%\n" +
	"\x05total\x18\x01 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x05total\"I\n" +
	"\x05Mkdir\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\"\x99\x01\n" +
	"\x06Rename\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04from\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04from\x12\x1b\n" +
	"\x02to\x18\x03 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x02to\x120\n" +
	"\bif_there\x18\x04 \x01(\x0e2\x15.jr2.guest.v1.IfThereR\aifThere\"j\n" +
	"\x06Remove\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\x12\x1e\n" +
	"\x03max\x18\x03 \x01(\rB\fº\x18\b\b\x01\x10\xff\xff\xff\xff\x0fR\x03max\"?\n" +
	"\fRemoveResult\x12/\n" +
	"\aremoved\x18\x01 \x01(\x0e2\x15.jr2.guest.v1.RemovedR\aremoved\"N\n" +
	"\n" +
	"DefaultAcl\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\"\x83\x01\n" +
	"\bFillFile\x12\x1f\n" +
	"\x04root\x18\x01 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x03R\x04root\x12\x1f\n" +
	"\x04path\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \x80 0\x04R\x04path\x125\n" +
	"\x05parts\x18\x03 \x03(\v2\x16.jr2.guest.v1.FillPartB\aº\x18\x03(\x80\bR\x05parts\"Y\n" +
	"\bFillPart\x12\x1e\n" +
	"\x04text\x18\x01 \x01(\tB\bº\x18\x04 \x80\x80@H\x00R\x04text\x12%\n" +
	"\x06secret\x18\x02 \x01(\tB\vº\x18\a\x18\x01 \xfd\x010\tH\x00R\x06secretB\x06\n" +
	"\x04part\"\xf9\x01\n" +
	"\n" +
	"MemoryKill\x120\n" +
	"\vlimit_bytes\x18\x01 \x01(\x04B\x0fº\x18\v\b\x01\x10\x80\x80\x80\x80\x80\x80\x80\x02R\n" +
	"limitBytes\x12&\n" +
	"\x06age_ms\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\xff\xff\xff\xff\xff\xff\xff\x0fR\x05ageMs\x12&\n" +
	"\adropped\x18\x03 \x01(\rB\fº\x18\b\b\x00\x10\xff\xff\xff\xff\x0fR\adropped\x12/\n" +
	"\x05guard\x18\x04 \x01(\v2\x17.jr2.guest.v1.GuardKillH\x00R\x05guard\x122\n" +
	"\x06kernel\x18\x05 \x01(\v2\x18.jr2.guest.v1.KernelKillH\x00R\x06kernelB\x04\n" +
	"\x02by\"r\n" +
	"\tGuardKill\x12.\n" +
	"\n" +
	"peak_bytes\x18\x01 \x01(\x04B\x0fº\x18\v\b\x01\x10\x80\x80\x80\x80\x80\x80\x80\x02R\tpeakBytes\x125\n" +
	"\x03top\x18\x02 \x03(\v2\x1b.jr2.guest.v1.KilledProcessB\x06º\x18\x02(\x05R\x03top\"T\n" +
	"\rKilledProcess\x12\x1c\n" +
	"\x04name\x18\x01 \x01(\tB\bº\x18\x04 @@@R\x04name\x12%\n" +
	"\x05bytes\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\x80\x80\x80\x80\x80\x80\x80\x02R\x05bytes\"d\n" +
	"\n" +
	"KernelKill\x12'\n" +
	"\tprocesses\x18\x01 \x01(\rB\tº\x18\x05\b\x01\x10\xe7\aR\tprocesses\x12-\n" +
	"\x05cause\x18\x02 \x01(\x0e2\x17.jr2.guest.v1.KillCauseR\x05cause\"n\n" +
	"\n" +
	"MemoryPeak\x12.\n" +
	"\n" +
	"peak_bytes\x18\x01 \x01(\x04B\x0fº\x18\v\b\x01\x10\x80\x80\x80\x80\x80\x80\x80\x02R\tpeakBytes\x120\n" +
	"\vlimit_bytes\x18\x02 \x01(\x04B\x0fº\x18\v\b\x00\x10\x80\x80\x80\x80\x80\x80\x80\x02R\n" +
	"limitBytes*C\n" +
	"\x05AtEnd\x12\x16\n" +
	"\x12AT_END_UNSPECIFIED\x10\x00\x12\x11\n" +
	"\rAT_END_RUN_ON\x10\x01\x12\x0f\n" +
	"\vAT_END_KILL\x10\x02*a\n" +
	"\fOutputStream\x12\x1d\n" +
	"\x19OUTPUT_STREAM_UNSPECIFIED\x10\x00\x12\x18\n" +
	"\x14OUTPUT_STREAM_STDOUT\x10\x01\x12\x18\n" +
	"\x14OUTPUT_STREAM_STDERR\x10\x02*m\n" +
	"\bStatKind\x12\x19\n" +
	"\x15STAT_KIND_UNSPECIFIED\x10\x00\x12\x12\n" +
	"\x0eSTAT_KIND_FILE\x10\x01\x12\x17\n" +
	"\x13STAT_KIND_DIRECTORY\x10\x02\x12\x13\n" +
	"\x0fSTAT_KIND_OTHER\x10\x04\"\x04\b\x03\x10\x03*{\n" +
	"\bFileKind\x12\x19\n" +
	"\x15FILE_KIND_UNSPECIFIED\x10\x00\x12\x12\n" +
	"\x0eFILE_KIND_FILE\x10\x01\x12\x17\n" +
	"\x13FILE_KIND_DIRECTORY\x10\x02\x12\x12\n" +
	"\x0eFILE_KIND_LINK\x10\x03\x12\x13\n" +
	"\x0fFILE_KIND_OTHER\x10\x04*L\n" +
	"\aIfThere\x12\x18\n" +
	"\x14IF_THERE_UNSPECIFIED\x10\x00\x12\x11\n" +
	"\rIF_THERE_FAIL\x10\x01\x12\x14\n" +
	"\x10IF_THERE_REPLACE\x10\x02*E\n" +
	"\aRemoved\x12\x17\n" +
	"\x13REMOVED_UNSPECIFIED\x10\x00\x12\x0f\n" +
	"\vREMOVED_ALL\x10\x01\x12\x10\n" +
	"\fREMOVED_PART\x10\x02*m\n" +
	"\tKillCause\x12\x1a\n" +
	"\x16KILL_CAUSE_UNSPECIFIED\x10\x00\x12\x14\n" +
	"\x10KILL_CAUSE_LIMIT\x10\x01\x12\x16\n" +
	"\x12KILL_CAUSE_SANDBOX\x10\x02\x12\x16\n" +
	"\x12KILL_CAUSE_UNKNOWN\x10\x03B=Z;github.com/snapwich/jr2/packages/custodian/internal/guestpbb\beditionsp\xe8\a"

var (
	file_jr2_guest_v1_guest_proto_rawDescOnce sync.Once
	file_jr2_guest_v1_guest_proto_rawDescData []byte
)

func file_jr2_guest_v1_guest_proto_rawDescGZIP() []byte {
	file_jr2_guest_v1_guest_proto_rawDescOnce.Do(func() {
		file_jr2_guest_v1_guest_proto_rawDescData = protoimpl.X.CompressGZIP(unsafe.Slice(unsafe.StringData(file_jr2_guest_v1_guest_proto_rawDesc), len(file_jr2_guest_v1_guest_proto_rawDesc)))
	})
	return file_jr2_guest_v1_guest_proto_rawDescData
}

var file_jr2_guest_v1_guest_proto_enumTypes = make([]protoimpl.EnumInfo, 7)
var file_jr2_guest_v1_guest_proto_msgTypes = make([]protoimpl.MessageInfo, 56)
var file_jr2_guest_v1_guest_proto_goTypes = []any{
	(AtEnd)(0),            // 0: jr2.guest.v1.AtEnd
	(OutputStream)(0),     // 1: jr2.guest.v1.OutputStream
	(StatKind)(0),         // 2: jr2.guest.v1.StatKind
	(FileKind)(0),         // 3: jr2.guest.v1.FileKind
	(IfThere)(0),          // 4: jr2.guest.v1.IfThere
	(Removed)(0),          // 5: jr2.guest.v1.Removed
	(KillCause)(0),        // 6: jr2.guest.v1.KillCause
	(*ToGuest)(nil),       // 7: jr2.guest.v1.ToGuest
	(*FromGuest)(nil),     // 8: jr2.guest.v1.FromGuest
	(*Hello)(nil),         // 9: jr2.guest.v1.Hello
	(*Error)(nil),         // 10: jr2.guest.v1.Error
	(*Done)(nil),          // 11: jr2.guest.v1.Done
	(*Spawn)(nil),         // 12: jr2.guest.v1.Spawn
	(*Inherit)(nil),       // 13: jr2.guest.v1.Inherit
	(*SecretRef)(nil),     // 14: jr2.guest.v1.SecretRef
	(*Stdin)(nil),         // 15: jr2.guest.v1.Stdin
	(*StdinEnd)(nil),      // 16: jr2.guest.v1.StdinEnd
	(*Signal)(nil),        // 17: jr2.guest.v1.Signal
	(*Pause)(nil),         // 18: jr2.guest.v1.Pause
	(*Resume)(nil),        // 19: jr2.guest.v1.Resume
	(*Started)(nil),       // 20: jr2.guest.v1.Started
	(*Output)(nil),        // 21: jr2.guest.v1.Output
	(*Exit)(nil),          // 22: jr2.guest.v1.Exit
	(*ExitUnknown)(nil),   // 23: jr2.guest.v1.ExitUnknown
	(*Read)(nil),          // 24: jr2.guest.v1.Read
	(*ReadResult)(nil),    // 25: jr2.guest.v1.ReadResult
	(*Write)(nil),         // 26: jr2.guest.v1.Write
	(*Stat)(nil),          // 27: jr2.guest.v1.Stat
	(*StatResult)(nil),    // 28: jr2.guest.v1.StatResult
	(*Lstat)(nil),         // 29: jr2.guest.v1.Lstat
	(*LstatResult)(nil),   // 30: jr2.guest.v1.LstatResult
	(*Readdir)(nil),       // 31: jr2.guest.v1.Readdir
	(*ReaddirResult)(nil), // 32: jr2.guest.v1.ReaddirResult
	(*Unlink)(nil),        // 33: jr2.guest.v1.Unlink
	(*Env)(nil),           // 34: jr2.guest.v1.Env
	(*EnvResult)(nil),     // 35: jr2.guest.v1.EnvResult
	(*StreamRead)(nil),    // 36: jr2.guest.v1.StreamRead
	(*Credit)(nil),        // 37: jr2.guest.v1.Credit
	(*ReadOpened)(nil),    // 38: jr2.guest.v1.ReadOpened
	(*Part)(nil),          // 39: jr2.guest.v1.Part
	(*ReadEnd)(nil),       // 40: jr2.guest.v1.ReadEnd
	(*StreamWrite)(nil),   // 41: jr2.guest.v1.StreamWrite
	(*Chunk)(nil),         // 42: jr2.guest.v1.Chunk
	(*Close)(nil),         // 43: jr2.guest.v1.Close
	(*Cancel)(nil),        // 44: jr2.guest.v1.Cancel
	(*WriteOpened)(nil),   // 45: jr2.guest.v1.WriteOpened
	(*Wrote)(nil),         // 46: jr2.guest.v1.Wrote
	(*WriteEnd)(nil),      // 47: jr2.guest.v1.WriteEnd
	(*Mkdir)(nil),         // 48: jr2.guest.v1.Mkdir
	(*Rename)(nil),        // 49: jr2.guest.v1.Rename
	(*Remove)(nil),        // 50: jr2.guest.v1.Remove
	(*RemoveResult)(nil),  // 51: jr2.guest.v1.RemoveResult
	(*DefaultAcl)(nil),    // 52: jr2.guest.v1.DefaultAcl
	(*FillFile)(nil),      // 53: jr2.guest.v1.FillFile
	(*FillPart)(nil),      // 54: jr2.guest.v1.FillPart
	(*MemoryKill)(nil),    // 55: jr2.guest.v1.MemoryKill
	(*GuardKill)(nil),     // 56: jr2.guest.v1.GuardKill
	(*KilledProcess)(nil), // 57: jr2.guest.v1.KilledProcess
	(*KernelKill)(nil),    // 58: jr2.guest.v1.KernelKill
	(*MemoryPeak)(nil),    // 59: jr2.guest.v1.MemoryPeak
	nil,                   // 60: jr2.guest.v1.Spawn.EnvEntry
	nil,                   // 61: jr2.guest.v1.Spawn.SecretEnvEntry
	nil,                   // 62: jr2.guest.v1.EnvResult.EnvEntry
}
var file_jr2_guest_v1_guest_proto_depIdxs = []int32{
	12, // 0: jr2.guest.v1.ToGuest.spawn:type_name -> jr2.guest.v1.Spawn
	15, // 1: jr2.guest.v1.ToGuest.stdin:type_name -> jr2.guest.v1.Stdin
	16, // 2: jr2.guest.v1.ToGuest.stdin_end:type_name -> jr2.guest.v1.StdinEnd
	17, // 3: jr2.guest.v1.ToGuest.signal:type_name -> jr2.guest.v1.Signal
	18, // 4: jr2.guest.v1.ToGuest.pause:type_name -> jr2.guest.v1.Pause
	19, // 5: jr2.guest.v1.ToGuest.resume:type_name -> jr2.guest.v1.Resume
	24, // 6: jr2.guest.v1.ToGuest.read:type_name -> jr2.guest.v1.Read
	26, // 7: jr2.guest.v1.ToGuest.write:type_name -> jr2.guest.v1.Write
	27, // 8: jr2.guest.v1.ToGuest.stat:type_name -> jr2.guest.v1.Stat
	29, // 9: jr2.guest.v1.ToGuest.lstat:type_name -> jr2.guest.v1.Lstat
	31, // 10: jr2.guest.v1.ToGuest.readdir:type_name -> jr2.guest.v1.Readdir
	33, // 11: jr2.guest.v1.ToGuest.unlink:type_name -> jr2.guest.v1.Unlink
	34, // 12: jr2.guest.v1.ToGuest.env:type_name -> jr2.guest.v1.Env
	36, // 13: jr2.guest.v1.ToGuest.stream_read:type_name -> jr2.guest.v1.StreamRead
	37, // 14: jr2.guest.v1.ToGuest.credit:type_name -> jr2.guest.v1.Credit
	41, // 15: jr2.guest.v1.ToGuest.stream_write:type_name -> jr2.guest.v1.StreamWrite
	42, // 16: jr2.guest.v1.ToGuest.chunk:type_name -> jr2.guest.v1.Chunk
	43, // 17: jr2.guest.v1.ToGuest.close:type_name -> jr2.guest.v1.Close
	44, // 18: jr2.guest.v1.ToGuest.cancel:type_name -> jr2.guest.v1.Cancel
	48, // 19: jr2.guest.v1.ToGuest.mkdir:type_name -> jr2.guest.v1.Mkdir
	49, // 20: jr2.guest.v1.ToGuest.rename:type_name -> jr2.guest.v1.Rename
	50, // 21: jr2.guest.v1.ToGuest.remove:type_name -> jr2.guest.v1.Remove
	52, // 22: jr2.guest.v1.ToGuest.default_acl:type_name -> jr2.guest.v1.DefaultAcl
	53, // 23: jr2.guest.v1.ToGuest.fill_file:type_name -> jr2.guest.v1.FillFile
	9,  // 24: jr2.guest.v1.FromGuest.hello:type_name -> jr2.guest.v1.Hello
	10, // 25: jr2.guest.v1.FromGuest.error:type_name -> jr2.guest.v1.Error
	11, // 26: jr2.guest.v1.FromGuest.done:type_name -> jr2.guest.v1.Done
	20, // 27: jr2.guest.v1.FromGuest.started:type_name -> jr2.guest.v1.Started
	21, // 28: jr2.guest.v1.FromGuest.output:type_name -> jr2.guest.v1.Output
	22, // 29: jr2.guest.v1.FromGuest.exit:type_name -> jr2.guest.v1.Exit
	25, // 30: jr2.guest.v1.FromGuest.read_result:type_name -> jr2.guest.v1.ReadResult
	28, // 31: jr2.guest.v1.FromGuest.stat_result:type_name -> jr2.guest.v1.StatResult
	30, // 32: jr2.guest.v1.FromGuest.lstat_result:type_name -> jr2.guest.v1.LstatResult
	32, // 33: jr2.guest.v1.FromGuest.readdir_result:type_name -> jr2.guest.v1.ReaddirResult
	35, // 34: jr2.guest.v1.FromGuest.env_result:type_name -> jr2.guest.v1.EnvResult
	38, // 35: jr2.guest.v1.FromGuest.read_opened:type_name -> jr2.guest.v1.ReadOpened
	39, // 36: jr2.guest.v1.FromGuest.part:type_name -> jr2.guest.v1.Part
	40, // 37: jr2.guest.v1.FromGuest.read_end:type_name -> jr2.guest.v1.ReadEnd
	45, // 38: jr2.guest.v1.FromGuest.write_opened:type_name -> jr2.guest.v1.WriteOpened
	46, // 39: jr2.guest.v1.FromGuest.wrote:type_name -> jr2.guest.v1.Wrote
	47, // 40: jr2.guest.v1.FromGuest.write_end:type_name -> jr2.guest.v1.WriteEnd
	51, // 41: jr2.guest.v1.FromGuest.remove_result:type_name -> jr2.guest.v1.RemoveResult
	55, // 42: jr2.guest.v1.FromGuest.memory_kill:type_name -> jr2.guest.v1.MemoryKill
	59, // 43: jr2.guest.v1.FromGuest.memory_peak:type_name -> jr2.guest.v1.MemoryPeak
	60, // 44: jr2.guest.v1.Spawn.env:type_name -> jr2.guest.v1.Spawn.EnvEntry
	0,  // 45: jr2.guest.v1.Spawn.at_end:type_name -> jr2.guest.v1.AtEnd
	13, // 46: jr2.guest.v1.Spawn.oom_inherit:type_name -> jr2.guest.v1.Inherit
	61, // 47: jr2.guest.v1.Spawn.secret_env:type_name -> jr2.guest.v1.Spawn.SecretEnvEntry
	1,  // 48: jr2.guest.v1.Output.stream:type_name -> jr2.guest.v1.OutputStream
	23, // 49: jr2.guest.v1.Exit.unknown:type_name -> jr2.guest.v1.ExitUnknown
	2,  // 50: jr2.guest.v1.StatResult.kind:type_name -> jr2.guest.v1.StatKind
	3,  // 51: jr2.guest.v1.LstatResult.kind:type_name -> jr2.guest.v1.FileKind
	62, // 52: jr2.guest.v1.EnvResult.env:type_name -> jr2.guest.v1.EnvResult.EnvEntry
	4,  // 53: jr2.guest.v1.Rename.if_there:type_name -> jr2.guest.v1.IfThere
	5,  // 54: jr2.guest.v1.RemoveResult.removed:type_name -> jr2.guest.v1.Removed
	54, // 55: jr2.guest.v1.FillFile.parts:type_name -> jr2.guest.v1.FillPart
	56, // 56: jr2.guest.v1.MemoryKill.guard:type_name -> jr2.guest.v1.GuardKill
	58, // 57: jr2.guest.v1.MemoryKill.kernel:type_name -> jr2.guest.v1.KernelKill
	57, // 58: jr2.guest.v1.GuardKill.top:type_name -> jr2.guest.v1.KilledProcess
	6,  // 59: jr2.guest.v1.KernelKill.cause:type_name -> jr2.guest.v1.KillCause
	14, // 60: jr2.guest.v1.Spawn.SecretEnvEntry.value:type_name -> jr2.guest.v1.SecretRef
	61, // [61:61] is the sub-list for method output_type
	61, // [61:61] is the sub-list for method input_type
	61, // [61:61] is the sub-list for extension type_name
	61, // [61:61] is the sub-list for extension extendee
	0,  // [0:61] is the sub-list for field type_name
}

func init() { file_jr2_guest_v1_guest_proto_init() }
func file_jr2_guest_v1_guest_proto_init() {
	if File_jr2_guest_v1_guest_proto != nil {
		return
	}
	file_jr2_guest_v1_limit_proto_init()
	file_jr2_guest_v1_guest_proto_msgTypes[0].OneofWrappers = []any{
		(*ToGuest_Spawn)(nil),
		(*ToGuest_Stdin)(nil),
		(*ToGuest_StdinEnd)(nil),
		(*ToGuest_Signal)(nil),
		(*ToGuest_Pause)(nil),
		(*ToGuest_Resume)(nil),
		(*ToGuest_Read)(nil),
		(*ToGuest_Write)(nil),
		(*ToGuest_Stat)(nil),
		(*ToGuest_Lstat)(nil),
		(*ToGuest_Readdir)(nil),
		(*ToGuest_Unlink)(nil),
		(*ToGuest_Env)(nil),
		(*ToGuest_StreamRead)(nil),
		(*ToGuest_Credit)(nil),
		(*ToGuest_StreamWrite)(nil),
		(*ToGuest_Chunk)(nil),
		(*ToGuest_Close)(nil),
		(*ToGuest_Cancel)(nil),
		(*ToGuest_Mkdir)(nil),
		(*ToGuest_Rename)(nil),
		(*ToGuest_Remove)(nil),
		(*ToGuest_DefaultAcl)(nil),
		(*ToGuest_FillFile)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[1].OneofWrappers = []any{
		(*FromGuest_Hello)(nil),
		(*FromGuest_Error)(nil),
		(*FromGuest_Done)(nil),
		(*FromGuest_Started)(nil),
		(*FromGuest_Output)(nil),
		(*FromGuest_Exit)(nil),
		(*FromGuest_ReadResult)(nil),
		(*FromGuest_StatResult)(nil),
		(*FromGuest_LstatResult)(nil),
		(*FromGuest_ReaddirResult)(nil),
		(*FromGuest_EnvResult)(nil),
		(*FromGuest_ReadOpened)(nil),
		(*FromGuest_Part)(nil),
		(*FromGuest_ReadEnd)(nil),
		(*FromGuest_WriteOpened)(nil),
		(*FromGuest_Wrote)(nil),
		(*FromGuest_WriteEnd)(nil),
		(*FromGuest_RemoveResult)(nil),
		(*FromGuest_MemoryKill)(nil),
		(*FromGuest_MemoryPeak)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[5].OneofWrappers = []any{
		(*Spawn_Cwd)(nil),
		(*Spawn_CwdNoLink)(nil),
		(*Spawn_OomScoreAdj)(nil),
		(*Spawn_OomInherit)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[7].OneofWrappers = []any{
		(*SecretRef_ValueOf)(nil),
		(*SecretRef_PathOf)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[15].OneofWrappers = []any{
		(*Exit_Code)(nil),
		(*Exit_Signal)(nil),
		(*Exit_Unknown)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[47].OneofWrappers = []any{
		(*FillPart_Text)(nil),
		(*FillPart_Secret)(nil),
	}
	file_jr2_guest_v1_guest_proto_msgTypes[48].OneofWrappers = []any{
		(*MemoryKill_Guard)(nil),
		(*MemoryKill_Kernel)(nil),
	}
	type x struct{}
	out := protoimpl.TypeBuilder{
		File: protoimpl.DescBuilder{
			GoPackagePath: reflect.TypeOf(x{}).PkgPath(),
			RawDescriptor: unsafe.Slice(unsafe.StringData(file_jr2_guest_v1_guest_proto_rawDesc), len(file_jr2_guest_v1_guest_proto_rawDesc)),
			NumEnums:      7,
			NumMessages:   56,
			NumExtensions: 0,
			NumServices:   0,
		},
		GoTypes:           file_jr2_guest_v1_guest_proto_goTypes,
		DependencyIndexes: file_jr2_guest_v1_guest_proto_depIdxs,
		EnumInfos:         file_jr2_guest_v1_guest_proto_enumTypes,
		MessageInfos:      file_jr2_guest_v1_guest_proto_msgTypes,
	}.Build()
	File_jr2_guest_v1_guest_proto = out.File
	file_jr2_guest_v1_guest_proto_goTypes = nil
	file_jr2_guest_v1_guest_proto_depIdxs = nil
}
