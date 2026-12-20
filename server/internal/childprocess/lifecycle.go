package childprocess

import (
	"os/exec"
	"runtime"
	"sync"
	"weak"
)

type processGate struct {
	mu     sync.Mutex
	reaped bool
}

var (
	gatesMu sync.Mutex
	gates   = map[weak.Pointer[exec.Cmd]]*processGate{}
)

func gateFor(cmd *exec.Cmd) *processGate {
	wp := weak.Make(cmd)
	gatesMu.Lock()
	defer gatesMu.Unlock()
	if g, ok := gates[wp]; ok {
		return g
	}
	g := &processGate{}
	gates[wp] = g
	runtime.AddCleanup(cmd, func(key weak.Pointer[exec.Cmd]) {
		gatesMu.Lock()
		delete(gates, key)
		gatesMu.Unlock()
	}, wp)
	return g
}

// Wait waits for cmd to exit and reaps it while synchronizing against
// concurrent Kill calls so Kill never signals a process group after Wait has
// reaped the child PID.
func Wait(cmd *exec.Cmd) error { return wait(cmd) }
