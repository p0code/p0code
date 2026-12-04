//go:build windows

package sidecar

import (
	"os"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// A job that kills its processes when its last handle closes. p0d never closes it, so Windows
// does when p0d exits, however it exits.
var job = sync.OnceValues(func() (windows.Handle, error) {
	handle, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(handle, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	if err != nil {
		windows.CloseHandle(handle)
		return 0, err
	}
	return handle, nil
})

// tieToParent makes process, and what it starts afterwards, end with p0d.
func tieToParent(process *os.Process) error {
	handle, err := job()
	if err != nil {
		return err
	}
	child, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(process.Pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(child)
	return windows.AssignProcessToJobObject(handle, child)
}
