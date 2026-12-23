package scan

import (
	"fmt"
	"testing"
)

// A folder a change was heard in is handed to one scan; past the most that are remembered one
// by one, every folder is.
func TestHeardFoldersAreHandedToOneScan(t *testing.T) {
	m := &Manager{}
	m.hear(watchedFolder{"lib", "/media/a"})
	m.hear(watchedFolder{"other", "/media/b"})
	if heard := m.takeHeard("lib"); len(heard) != 1 || !heard["/media/a"] {
		t.Fatalf("heard %v", heard)
	}
	if heard := m.takeHeard("lib"); len(heard) != 0 {
		t.Fatalf("heard twice: %v", heard)
	}
	for n := range maxHeard + 5 {
		m.hear(watchedFolder{"lib", fmt.Sprint("/media/", n)})
	}
	if heard := m.takeHeard("lib"); len(heard) != 1 || !heard[""] {
		t.Fatalf("%d folders remembered; want every folder", len(heard))
	}
}
