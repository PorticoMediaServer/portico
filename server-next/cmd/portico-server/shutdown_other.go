//go:build !windows

package main

import "context"

func withPlatformShutdown(parent context.Context, stopParent context.CancelFunc) (context.Context, context.CancelFunc) {
	return parent, stopParent
}
