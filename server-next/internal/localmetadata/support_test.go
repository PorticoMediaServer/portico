package localmetadata

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestCleanAudioTagJSONLists(t *testing.T) {
	raw, err := json.Marshal([]string{"  Daft\tPunk\n", "Pharrell\x00 Williams ", "   ", "Nile   Rodgers"})
	if err != nil {
		t.Fatal(err)
	}
	cleaned := CleanAudioTag("artists", string(raw))
	var got []string
	if err := json.Unmarshal([]byte(cleaned), &got); err != nil {
		t.Fatalf("CleanAudioTag broke JSON array %q: %v", cleaned, err)
	}
	want := []string{"Daft Punk", "Pharrell Williams", "Nile Rodgers"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("artists = %#v, want %#v", got, want)
	}

	if got := CleanAudioTag("genres", `["  ", "\t\n"]`); got != "" {
		t.Fatalf("empty cleaned JSON list = %q, want empty", got)
	}

	if got := CleanAudioTag("title", "  Hello\t\nWorld  "); got != "Hello World" {
		t.Fatalf("scalar title = %q, want %q", got, "Hello World")
	}
}
