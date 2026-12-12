package auth

import (
	"net"
	"net/netip"
	"syscall"
)

func defaultGateway() netip.Addr {
	rib, err := syscall.RouteRIB(syscall.NET_RT_DUMP, 0)
	if err != nil {
		return netip.Addr{}
	}
	messages, err := syscall.ParseRoutingMessage(rib)
	if err != nil {
		return netip.Addr{}
	}
	for _, message := range messages {
		route, ok := message.(*syscall.RouteMessage)
		// Interface-scoped routes do not choose the machine's default interface.
		if !ok || route.Header.Flags&(syscall.RTF_UP|syscall.RTF_GATEWAY) != syscall.RTF_UP|syscall.RTF_GATEWAY ||
			route.Header.Flags&(syscall.RTF_REJECT|syscall.RTF_BLACKHOLE|syscall.RTF_IFSCOPE) != 0 {
			continue
		}
		addresses, err := syscall.ParseRoutingSockaddr(route)
		if err != nil {
			continue
		}
		gateway := darwinDefaultGateway(addresses)
		if !gateway.IsValid() {
			continue
		}
		iface, err := net.InterfaceByIndex(int(route.Header.Index))
		if err != nil || iface.Flags&net.FlagUp == 0 {
			continue
		}
		return gateway
	}
	return netip.Addr{}
}

func darwinDefaultGateway(addresses []syscall.Sockaddr) netip.Addr {
	if len(addresses) <= syscall.RTAX_NETMASK {
		return netip.Addr{}
	}
	addr := func(sa syscall.Sockaddr) netip.Addr {
		if v4, ok := sa.(*syscall.SockaddrInet4); ok {
			return netip.AddrFrom4(v4.Addr)
		}
		return netip.Addr{}
	}
	destination, gateway, mask := addr(addresses[syscall.RTAX_DST]), addr(addresses[syscall.RTAX_GATEWAY]), addr(addresses[syscall.RTAX_NETMASK])
	if !destination.IsValid() || !destination.IsUnspecified() || (mask.IsValid() && !mask.IsUnspecified()) || !gateway.IsValid() || gateway.IsUnspecified() {
		return netip.Addr{}
	}
	return gateway
}
