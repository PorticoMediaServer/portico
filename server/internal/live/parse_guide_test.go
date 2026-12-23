package live

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func guideTitles(t *testing.T, guide string) ([]string, LiveSourceReport, error) {
	t.Helper()
	var report LiveSourceReport
	var titles []string
	err := ParseGuide(strings.NewReader(guide), &report,
		func(c GuideChannel) error { titles = append(titles, "#"+c.Key); return nil },
		func(p Programme) error { titles = append(titles, p.Title); return nil })
	return titles, report, err
}

func listing(hour int, inner string) string {
	return fmt.Sprintf("<programme channel=\"a\" start=\"202612110%d0000 +0000\" stop=\"202612110%d0000 +0000\">%s</programme>\n", hour, hour+1, inner)
}

// Listings after a malformed one come in: were they left out, every recording booked on them
// would be taken for a programme the source dropped.
func TestAMalformedSectionOfAGuideCostsOnlyItself(t *testing.T) {
	good := func(hour int) string { return listing(hour, fmt.Sprintf("<title>Good %d</title>", hour)) }
	for name, bad := range map[string]string{
		"mismatched end":      listing(2, "<title>Bad</titel>"),
		"bare less-than":      listing(2, "<title>1 < 2</title>"),
		"stray end":           "</programme></b>\n",
		"quote left open":     `<programme channel="a start="x" stop=">` + "<title>Bad</title></programme>\n",
		"no end":              `<programme channel="a" start="20261211020000 +0000" stop="20261211030000 +0000"><title>Bad</title>` + "\n",
		"cut short":           "<programme ",
		"unclosed inner":      listing(2, "<title>Bad<desc>More</title>"),
		"bad channel":         "<channel id=\"b\"><display-name>B</nam></channel>\n",
		"malformed unknown":   "<extra><x></y></extra>\n",
		"control of a sort <": "<",
	} {
		t.Run(name, func(t *testing.T) {
			titles, _, err := guideTitles(t, `<?xml version="1.0"?><tv><channel id="a"><display-name>A</display-name></channel>`+
				good(1)+bad+good(4)+good(5)+`<channel id="z"><display-name>Z</display-name></channel></tv >`+"\n<!-- end -->")
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{"#a", "Good 1", "Good 4", "Good 5", "#z"} {
				if n := len(titles) - len(slices.DeleteFunc(slices.Clone(titles), func(s string) bool { return s == want })); n != 1 {
					t.Errorf("%q came in %d times: %q", want, n, titles)
				}
			}
		})
	}
}

func TestAMalformedSectionKeepsTheGuidesEncoding(t *testing.T) {
	titles, report, err := guideTitles(t, "<?xml version=\"1.0\" encoding=\"iso-8859-1\"?><tv>"+
		listing(1, "<title>One</titel>")+listing(2, "<title>Caf\xe9</title>")+"</tv>")
	if err != nil || !slices.Contains(titles, "Caf\u00e9") {
		t.Fatalf("titles %q, %v", titles, err)
	}
	if report.SkippedProgrammes == 0 || len(report.Examples) == 0 {
		t.Errorf("the report says nothing of it: %+v", report)
	}
}

// A guide cut short is no guide: the one already held stays.
func TestAGuideWithoutItsEndIsRefused(t *testing.T) {
	whole := "<tv>" + listing(1, "<title>One</title>") + listing(2, "<title>Two</titel>") + listing(3, "<title>Three</title>")
	if _, _, err := guideTitles(t, whole+"</tv>"); err != nil {
		t.Fatal(err)
	}
	for cut := len("<tv>"); cut <= len(whole); cut++ {
		if _, _, err := guideTitles(t, whole[:cut]); !errors.Is(err, errGuideCut) {
			t.Fatalf("cut after %q: %v", whole[max(0, cut-20):cut], err)
		}
	}
}
