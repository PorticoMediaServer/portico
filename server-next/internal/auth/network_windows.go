package auth

import (
	"net/netip"
	"unsafe"

	"golang.org/x/sys/windows"
)

func defaultGateway() netip.Addr {
	var table *windows.MibIpForwardTable2
	if windows.GetIpForwardTable2(windows.AF_INET, &table) != nil {
		return netip.Addr{}
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))
	var best *windows.MibIpForwardRow2
	var metric uint64 = ^uint64(0)
	for i := range table.Rows() {
		row := &table.Rows()[i]
		if !windowsDefaultRoute(*row) {
			continue
		}
		iface := windows.MibIpInterfaceRow{Family: windows.AF_INET, InterfaceLuid: row.InterfaceLuid}
		if windows.GetIpInterfaceEntry(&iface) != nil || iface.Connected == 0 || iface.DisableDefaultRoutes != 0 {
			continue
		}
		cost := uint64(row.Metric) + uint64(iface.Metric)
		if cost < metric {
			best, metric = row, cost
		}
	}
	if best == nil {
		return netip.Addr{}
	}
	return windowsRouteAddress(best.NextHop)
}

func windowsDefaultRoute(row windows.MibIpForwardRow2) bool {
	return row.DestinationPrefix.PrefixLength == 0 && row.DestinationPrefix.Prefix.Family == windows.AF_INET &&
		windowsRouteAddress(row.DestinationPrefix.Prefix).IsUnspecified() && row.NextHop.Family == windows.AF_INET &&
		!windowsRouteAddress(row.NextHop).IsUnspecified() && row.Loopback == 0 && row.ValidLifetime != 0
}

func windowsRouteAddress(raw windows.RawSockaddrInet) netip.Addr {
	if raw.Family == windows.AF_INET {
		return netip.AddrFrom4((*windows.RawSockaddrInet4)(unsafe.Pointer(&raw)).Addr)
	}
	return netip.Addr{}
}
