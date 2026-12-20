//go:build windows

package main

import (
	"context"
	"fmt"
	"os"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// withPlatformShutdown extends OS signal handling on Windows with a per-PID
// named manual-reset event (`Local\PorticoServerStop-<pid>`). Release builds
// compile with `-H windowsgui` and have no top-level window or console, so
// WM_CLOSE and taskkill without /F cannot reach them; the NSIS installer and
// uninstaller signal this event to trigger main.go's clean shutdown path.
func withPlatformShutdown(parent context.Context, stopParent context.CancelFunc) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	stopEvent, err := createStopEvent()
	if err != nil {
		return ctx, func() {
			cancel()
			stopParent()
		}
	}
	doneEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(stopEvent)
		return ctx, func() {
			cancel()
			stopParent()
		}
	}
	var once sync.Once
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer windows.CloseHandle(stopEvent)
		defer windows.CloseHandle(doneEvent)
		ev, waitErr := windows.WaitForMultipleObjects([]windows.Handle{stopEvent, doneEvent}, false, windows.INFINITE)
		if waitErr == nil && ev == windows.WAIT_OBJECT_0 {
			cancel()
		}
	}()
	go func() {
		select {
		case <-parent.Done():
			_ = windows.SetEvent(doneEvent)
		case <-done:
		}
	}()
	return ctx, func() {
		once.Do(func() {
			cancel()
			stopParent()
			_ = windows.SetEvent(doneEvent)
			<-done
		})
	}
}

func createStopEvent() (windows.Handle, error) {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return 0, err
	}
	// Grant access only to SYSTEM, Administrators (elevated installer), and the
	// account running portico-server.exe.
	sddl := fmt.Sprintf("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;%s)", tu.User.Sid.String())
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return 0, err
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	name, err := windows.UTF16PtrFromString(fmt.Sprintf(`Local\PorticoServerStop-%d`, os.Getpid()))
	if err != nil {
		return 0, err
	}
	handle, err := windows.CreateEvent(sa, 1, 0, name)
	if err != nil {
		// Reject a pre-existing event (ERROR_ALREADY_EXISTS) as well as creation failures.
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return 0, err
	}
	return handle, nil
}
