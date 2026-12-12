package precondition

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/apikit/apierror"
)

func assertPreconditionCode(t testing.TB, err error, want string) {
	t.Helper()
	var api *apierror.Error
	if !errors.As(err, &api) || api.Code != want {
		t.Fatalf("err = %v, want apierror code %q", err, want)
	}
}

func FuzzPreconditionMatch(f *testing.F) {
	f.Add(`"rev-1"`, "", "rev-1", false)
	f.Add(`W/"rev-1"`, "", "rev-1", false)
	f.Add(`w/"rev-1"`, "", "rev-1", false)
	f.Add(`*`, "", "rev-1", false)
	f.Add(`"rev-1", "rev-2"`, "", "rev-1", false)
	f.Add(`"rev-1"`, `"rev-1"`, "rev-1", true)
	f.Add(`"rev-1"`, `"rev-2"`, "rev-1", true)
	f.Add("rev-1", "", "rev-1", false)
	f.Add(`"rev-1"`+"\r\nX-Injected: 1", "", "rev-1", false)
	f.Add(`"rev`+"\r\n"+`1"`, "", "rev\r\n1", false)
	f.Add(`"a\"b"`, "", `a"b`, false)
	f.Add("", "", "rev-1", false)
	f.Add(`""`, "", "", false)
	f.Add(` "rev-1" `, "", "rev-1", false)

	f.Fuzz(func(t *testing.T, header1, header2, revision string, multiHeader bool) {
		current := map[string]string{"rev": revision}

		// 1. Exact Match characterization on arbitrary If-Match and revision inputs.
		req := httptest.NewRequest("PATCH", "/v1/item", nil)
		req.Header.Add("If-Match", header1)
		if multiHeader {
			req.Header.Add("If-Match", header2)
		}
		err := Match(req, revision, current)

		validRev := revision != "" && !strings.ContainsAny(revision, "\"\r\n")
		wantOK := !multiHeader && validRev && header1 == `"`+revision+`"`
		if wantOK {
			if err != nil {
				t.Fatalf("valid strong If-Match %q for rev %q failed: %v", header1, revision, err)
			}
		} else {
			assertPreconditionCode(t, err, "revision_mismatch")
		}

		// 2. Weak ETags (W/"..." and w/"...") MUST ALWAYS be rejected.
		for _, weak := range []string{`W/"` + revision + `"`, `w/"` + revision + `"`} {
			rWeak := httptest.NewRequest("PATCH", "/v1/item", nil)
			rWeak.Header.Set("If-Match", weak)
			assertPreconditionCode(t, Match(rWeak, revision, current), "revision_mismatch")
		}

		// 3. Wildcard '*' MUST ALWAYS be rejected.
		rStar := httptest.NewRequest("PATCH", "/v1/item", nil)
		rStar.Header.Set("If-Match", "*")
		assertPreconditionCode(t, Match(rStar, revision, current), "revision_mismatch")

		// 4. Multi-header If-Match (even duplicate exact strong validators) MUST be rejected.
		rMulti := httptest.NewRequest("PATCH", "/v1/item", nil)
		strong := `"` + revision + `"`
		rMulti.Header.Add("If-Match", strong)
		rMulti.Header.Add("If-Match", strong)
		assertPreconditionCode(t, Match(rMulti, revision, current), "revision_mismatch")

		// 5. Comma-separated multi-ETag header MUST be rejected.
		rComma := httptest.NewRequest("PATCH", "/v1/item", nil)
		rComma.Header.Set("If-Match", strong+", "+strong)
		assertPreconditionCode(t, Match(rComma, revision, current), "revision_mismatch")

		// 6. CRLF in revision or header MUST ALWAYS be rejected.
		for _, badRev := range []string{revision + "\r", revision + "\n", revision + "\r\n", revision + `"`} {
			rBad := httptest.NewRequest("PATCH", "/v1/item", nil)
			rBad.Header.Set("If-Match", `"`+badRev+`"`)
			assertPreconditionCode(t, Match(rBad, badRev, current), "revision_mismatch")
		}
		for _, crlfHdr := range []string{strong + "\r", strong + "\n", strong + "\r\n"} {
			rCRLF := httptest.NewRequest("PATCH", "/v1/item", nil)
			rCRLF.Header.Set("If-Match", crlfHdr)
			assertPreconditionCode(t, Match(rCRLF, revision, current), "revision_mismatch")
		}

		// 7. Missing If-Match header MUST return revision_required.
		rEmpty := httptest.NewRequest("PATCH", "/v1/item", nil)
		assertPreconditionCode(t, Match(rEmpty, revision, current), "revision_required")

		// 8. Create (If-None-Match) strictness on arbitrary headers.
		rCreate := httptest.NewRequest("PUT", "/v1/item", nil)
		rCreate.Header.Add("If-None-Match", header1)
		if multiHeader {
			rCreate.Header.Add("If-None-Match", header2)
		}
		createErrFalse := Create(rCreate, false)
		createErrTrue := Create(rCreate, true)
		if !multiHeader && header1 == "*" {
			if createErrFalse != nil {
				t.Fatalf("Create(If-None-Match: *, exists=false) failed: %v", createErrFalse)
			}
			assertPreconditionCode(t, createErrTrue, "revision_mismatch")
		} else {
			assertPreconditionCode(t, createErrFalse, "revision_required")
			assertPreconditionCode(t, createErrTrue, "revision_required")
		}
	})
}
