//go:build !linux && !darwin && !windows

package childprocess

func waitUntilExit(int) bool { return false }
