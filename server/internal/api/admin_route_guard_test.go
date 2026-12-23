package api

import (
	"net/http/httptest"
	"testing"
)

// Every route with which the owner or an administrator changes something says whether a
// device that only remembers their PIN may use it, in one list and not both. A list never
// names a route that is gone. A route nobody has decided about asks for the PIN.
func TestEveryAdminChangeDeclaresWhetherItAsksForThePIN(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	registered := map[string]bool{}
	for _, route := range s.Routes() {
		registered[route.Pattern] = true
		_, sensitive := sensitiveRoutes[route.Pattern]
		everyday := everydayRoutes[route.Pattern]
		if sensitive && everyday {
			t.Errorf("%s is listed as both sensitive and everyday", route.Pattern)
		}
		if mustDeclare(route) && !sensitive && !everyday {
			t.Errorf("%s is in neither sensitiveRoutes nor everydayRoutes: decide whether a device left on the owner's profile may use it", route.Pattern)
		}
		if everyday && !mustDeclare(route) {
			t.Errorf("%s is listed as everyday but is not an owner's or administrator's change", route.Pattern)
		}
	}
	for pattern := range sensitiveRoutes {
		if !registered[pattern] {
			t.Errorf("sensitiveRoutes names %s, which is not a route", pattern)
		}
	}
	for pattern := range everydayRoutes {
		if !registered[pattern] {
			t.Errorf("everydayRoutes names %s, which is not a route", pattern)
		}
	}
	r := httptest.NewRequest("POST", "/", nil)
	if !asksForPIN(&Route{Pattern: "POST /v1/admin/undecided", Access: Owner}, r) {
		t.Error("an owner's route nobody has decided about does not ask for the PIN")
	}
	if asksForPIN(&Route{Pattern: "POST /v1/anything", Access: WithProfile}, r) || asksForPIN(&Route{Pattern: "GET /v1/admin/undecided", Access: Owner}, r) {
		t.Error("a route that needs no decision asks for the PIN")
	}
}
