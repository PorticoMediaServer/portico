//go:build windows

package main

import (
	"log/slog"
	"unsafe"

	"golang.org/x/sys/windows"
)

// serverJob binds portico-server.exe and its child processes (ffmpeg, ffprobe,
// portico-disc, rclone) to a Windows Job Object with KILL_ON_JOB_CLOSE so no
// orphaned child survives server exit or upgrade termination and locks files in
// the install directory. BREAKAWAY_OK is also set so restartSelf's detached
// relaunch helper can intentionally break away from this job and outlive exit.
var serverJob windows.Handle

func adoptProcessTree(log *slog.Logger) {
	if serverJob != 0 {
		return
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		log.Warn("could not create Windows child-process job object", "error", err)
		return
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_BREAKAWAY_OK
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	); err != nil {
		_ = windows.CloseHandle(job)
		log.Warn("could not configure Windows child-process job object", "error", err)
		return
	}
	if err := windows.AssignProcessToJobObject(job, windows.CurrentProcess()); err != nil {
		_ = windows.CloseHandle(job)
		log.Warn("could not assign process to Windows job object", "error", err)
		return
	}
	serverJob = job
}

// releaseJobKillOnClose clears KILL_ON_JOB_CLOSE on serverJob as a last-resort
// fallback when restartSelf cannot spawn its relaunch helper with
// CREATE_BREAKAWAY_FROM_JOB (called only after run() has already shut down all
// media streams and child tools cleanly).
func releaseJobKillOnClose() {
	if serverJob == 0 {
		return
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	_, _ = windows.SetInformationJobObject(
		serverJob,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	)
}
