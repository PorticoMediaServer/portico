// Package sorttext makes the stored sort title: folded, article-free and number-aware, so the
// database's plain byte order is the order a person expects, whatever the host's locale.
// Copied from the previous server, where it was not tied to storage.
package sorttext

import (
	"fmt"
	"strings"
	"unicode"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

var articles = map[string][]string{
	"en": {"the ", "an ", "a "},
	"fr": {"les ", "une ", "des ", "le ", "la ", "un ", "l'", "l’"},
	"es": {"los ", "las ", "una ", "unos ", "unas ", "el ", "la ", "un "},
	"de": {"der ", "die ", "das ", "ein ", "eine "},
	"it": {"gli ", "uno ", "una ", "il ", "lo ", "la ", "le ", "un ", "i ", "l'", "l’"},
	"pt": {"uma ", "uns ", "umas ", "os ", "as ", "um ", "o ", "a "},
	"nl": {"een ", "het ", "de "},
}

// Fold removes case and accents: "Éclair" and "eclair" fold to the same text.
func Fold(value string) string {
	if folded, ok := foldASCII(value); ok {
		return folded
	}
	value = cases.Fold().String(strings.TrimSpace(value))
	value = norm.NFD.String(value)
	var b strings.Builder
	for _, r := range value {
		switch r {
		case 'ø':
			b.WriteString("o")
			continue
		case 'ł':
			b.WriteString("l")
			continue
		case 'đ', 'ð':
			b.WriteString("d")
			continue
		case 'æ':
			b.WriteString("ae")
			continue
		case 'œ':
			b.WriteString("oe")
			continue
		}
		if !unicode.Is(unicode.Mn, r) {
			b.WriteRune(r)
		}
	}
	return norm.NFC.String(b.String())
}

func isASCIISpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r'
}

func foldASCII(value string) (string, bool) {
	hasUpper := false
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c >= 0x80 {
			return "", false
		}
		if c >= 'A' && c <= 'Z' {
			hasUpper = true
		}
	}
	start, end := 0, len(value)
	for start < end && isASCIISpace(value[start]) {
		start++
	}
	for end > start && isASCIISpace(value[end-1]) {
		end--
	}
	value = value[start:end]
	if !hasUpper {
		return value, true
	}
	buf := make([]byte, len(value))
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		buf[i] = c
	}
	return string(buf), true
}

// Key honors an explicit sort title without removing its articles.
// Unknown metadata languages do not guess which words are articles.
func Key(title, explicit, language string) string {
	if strings.TrimSpace(explicit) != "" {
		return natural(stripLeading(Fold(explicit)))
	}
	title = stripLeading(strings.TrimSpace(title))
	base := strings.ToLower(strings.SplitN(language, "-", 2)[0])
	// No metadata language (music and audiobook entities, local-only libraries) sorts as the
	// product's source language, so "The Beatles" files under B like "The Avengers" does.
	if base == "" {
		base = "en"
	}
	lower := strings.ToLower(title)
	for _, article := range articles[base] {
		if strings.HasPrefix(lower, article) && len(title) > len(article) {
			title = title[len(article):]
			break
		}
	}
	return natural(stripLeading(Fold(title)))
}

// Letter is the alphabet-jump bucket of a key: its first letter, or "#" for anything else.
func Letter(value string) string {
	for _, r := range Fold(value) {
		if unicode.IsLetter(r) {
			return string(unicode.ToUpper(r))
		}
		return "#"
	}
	return "#"
}

// stripLeading leaves the first letter or number as the ordering boundary.
func stripLeading(value string) string {
	return strings.TrimLeftFunc(value, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) })
}

// natural encodes arbitrary-length ASCII number runs by magnitude, without
// integer overflow. The leading digit keeps numeric titles in the # bucket.
// Equal numeric values (including leading zeroes) share a key; the item id breaks ties.
func natural(value string) string {
	hasDigit := false
	for i := 0; i < len(value); i++ {
		if value[i] >= '0' && value[i] <= '9' {
			hasDigit = true
			break
		}
	}
	if !hasDigit {
		return value
	}
	var b strings.Builder
	b.Grow(len(value) + 16)
	for i := 0; i < len(value); {
		if value[i] < '0' || value[i] > '9' {
			b.WriteByte(value[i])
			i++
			continue
		}
		end := i
		for end < len(value) && value[end] >= '0' && value[end] <= '9' {
			end++
		}
		digits := strings.TrimLeft(value[i:end], "0")
		if digits == "" {
			digits = "0"
		}
		fmt.Fprintf(&b, "0%010d:%s;", len(digits), digits)
		i = end
	}
	return b.String()
}
