//go:build !unix

package streaming

import "os/exec"

func pauseProcess(*exec.Cmd) bool { return false }

func resumeProcess(*exec.Cmd) {}
