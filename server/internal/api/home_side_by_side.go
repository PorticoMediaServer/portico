package api

import "sync"

// homeReadsAtOnce is how many of Home's reads run side by side. The smallest server keeps
// four connections for reading, so one Home never holds them all.
const homeReadsAtOnce = 3

// sideBySide runs reads that do not depend on each other side by side, at most
// homeReadsAtOnce at a time, and answers as if they had run one after another: the error is
// the first failing read's in the order given. A failure does not stop the others, so an
// earlier read is never cut short by a later one's failure; they only read, and what they
// read is dropped. A fault in one is raised again here, on the request's own goroutine,
// where the server already answers for it.
func sideBySide(reads ...func() error) error {
	errs, faults := make([]error, len(reads)), make([]any, len(reads))
	slots := make(chan struct{}, homeReadsAtOnce)
	var wait sync.WaitGroup
	for n, read := range reads {
		wait.Add(1)
		slots <- struct{}{}
		go func() {
			defer wait.Done()
			defer func() { <-slots }()
			defer func() { faults[n] = recover() }()
			errs[n] = read()
		}()
	}
	wait.Wait()
	for n := range reads {
		if faults[n] != nil {
			panic(faults[n])
		}
		if errs[n] != nil {
			return errs[n]
		}
	}
	return nil
}
