package api

import (
	"testing"

	"github.com/PorticoMediaServer/portico/server/internal/together"
)

// Two people changing the queue at once: the one whose copy is out of date is refused with
// the queue as it is now, rather than undoing what the other did. An app which names no
// revision replaces the queue.
func TestAnOutOfDateQueueDoesNotReplaceTheGroups(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	host := th.owner.AccessToken
	_, made := th.room("POST", "/v1/groups", host, GroupCreate{Name: "Movie night", Control: "everyone"})
	type stale struct {
		Error struct {
			Code    string `json:"code"`
			Current Room   `json:"current"`
		} `json:"error"`
	}
	put := func(revision string, entries ...GroupQueueEntry) (int, Room, string) {
		t.Helper()
		r := newRequest("PUT", "/v1/groups/"+made.ID+"/queue", host, GroupQueue{Entries: entries})
		if revision != "" {
			r.Header.Set("If-Match", revision)
		}
		w := serve(th.s, r)
		if w.Code != 200 {
			var refused stale
			jsonInto(w, &refused)
			return w.Code, refused.Error.Current, refused.Error.Code
		}
		var room Room
		jsonInto(w, &room)
		return w.Code, room, ""
	}
	code, first, _ := put(`"`+made.QueueRevision+`"`, GroupQueueEntry{ItemID: th.film})
	if code != 200 || first.QueueRevision == made.QueueRevision {
		t.Fatalf("the first change answered %d, revision %s after %s", code, first.QueueRevision, made.QueueRevision)
	}
	for _, old := range []string{`"` + made.QueueRevision + `"`, `"nonsense"`, `"99"`} {
		code, now, why := put(old, GroupQueueEntry{ItemID: th.song})
		if code != 412 || why != "group_queue_changed" || now.QueueRevision != first.QueueRevision ||
			len(now.Queue) != 1 || now.Queue[0].ItemID != th.film {
			t.Fatalf("If-Match %s answered %d %s with %+v", old, code, why, now.Queue)
		}
	}
	kept := GroupQueueEntry{EntryID: first.Queue[0].EntryID}
	if code, same, _ := put(first.QueueRevision, kept); code != 200 || same.QueueRevision != first.QueueRevision {
		t.Fatalf("sending the queue as it is answered %d, revision %s", code, same.QueueRevision)
	}
	if code, both, _ := put(first.QueueRevision, kept, GroupQueueEntry{ItemID: th.song}); code != 200 || len(both.Queue) != 2 {
		t.Fatalf("a change made on the current queue answered %d", code)
	}
	if code, room, _ := put("", GroupQueueEntry{ItemID: th.song}); code != 200 || len(room.Queue) != 1 {
		t.Fatalf("a change naming no revision answered %d", code)
	}
}

// Asking for a group again after leaving it starts another: the first is no longer theirs.
func TestStartingAGroupAgainAfterLeavingIt(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	host := th.owner.AccessToken
	ask := GroupCreate{Name: "Movie night", Control: "host"}
	_, first := th.room("POST", "/v1/groups", host, ask)
	addMember(t, th.s, host, "ada", "member")
	ada := signInAs(t, th.s, "ada", testPassword, 2).AccessToken
	if code, _ := th.room("POST", "/v1/groups/join", ada, GroupJoin{Code: first.Invitation.Code}); code != 200 {
		t.Fatalf("joining answered %d", code)
	}
	if code := status(t, th.s, "DELETE", "/v1/groups/"+first.ID+"/me", host, nil); code != 204 {
		t.Fatalf("leaving answered %d", code)
	}
	code, second := th.room("POST", "/v1/groups", host, ask)
	if code != 201 || second.ID == first.ID || second.You.MemberID == "" {
		t.Fatalf("starting again answered %d %+v", code, second.You)
	}
	if _, err := th.s.room(newRequest("GET", "/", host, nil), together.Group{}, nil); err == nil {
		t.Fatal("a group the caller is not in was shown to it")
	}
}
