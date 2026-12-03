package auth

import (
	"net/netip"
	"os"
)

func defaultGateway() netip.Addr {
	table, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return netip.Addr{}
	}
	return gatewayIn(string(table))
}
