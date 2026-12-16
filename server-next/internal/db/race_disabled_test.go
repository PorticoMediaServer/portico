//go:build !race

package db

// RaceEnabled reports whether tests were built with -race.
const RaceEnabled = false
