package syscallfilter

import (
	"syscall"
	"testing"
)

// A kernel with `ia32_emulation=off` answers `int 0x80` with a fault. Here a read of a page that is gone stands for it.
func TestAFaultOfA32BitCallIsARefusal(t *testing.T) {
	page, err := syscall.Mmap(-1, 0, syscall.Getpagesize(), syscall.PROT_READ, syscall.MAP_PRIVATE|syscall.MAP_ANON)
	if err != nil {
		t.Fatal(err)
	}
	first := &page[0]
	if err := syscall.Munmap(page); err != nil {
		t.Fatal(err)
	}
	fault := func(_, _, _, _ uint32) int32 { return int32(*first) }
	if _, err := call32(fault, 0, 0, 0, 0); judge(CallSocket32, err).Result != Refused {
		t.Errorf("the fault gave %v", err)
	}
}
