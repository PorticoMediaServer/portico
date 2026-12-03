//go:build !linux && !darwin && !windows

package auth

import "net/netip"

func defaultGateway() netip.Addr { return netip.Addr{} }
