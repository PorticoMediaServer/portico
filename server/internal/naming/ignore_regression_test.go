package naming

import "testing"

func TestIgnoreRulesMatchLeadingSlashEquivalence(t *testing.T) {
	cases := []struct {
		name     string
		scope    string
		contents string
		root     bool
		dir      bool
		paths    []string
		want     bool
	}{
		{
			name:     "scoped basename rule matches leading slash and backslash",
			scope:    "Film",
			contents: "*.mkv",
			root:     false,
			paths:    []string{"Film/a.mkv", "/Film/a.mkv", "./Film/a.mkv", `\Film\a.mkv`, "//Film//a.mkv"},
			want:     true,
		},
		{
			name:     "scoped rule with leading slash in scope matches all forms",
			scope:    "/Film/",
			contents: "nested/*.mkv",
			root:     false,
			paths:    []string{"Film/nested/a.mkv", "/Film/nested/a.mkv", `./Film/nested/a.mkv`, `\Film\nested\a.mkv`},
			want:     true,
		},
		{
			name:     "root slash pattern matches leading slash",
			scope:    "",
			contents: "Film/*.mkv",
			root:     true,
			paths:    []string{"Film/a.mkv", "/Film/a.mkv", "./Film/a.mkv", `\Film\a.mkv`},
			want:     true,
		},
		{
			name:     "directory pattern matches with leading slash",
			scope:    "",
			contents: "Extras/",
			root:     true,
			dir:      true,
			paths:    []string{"Extras", "/Extras", "/Extras/", "./Extras"},
			want:     true,
		},
		{
			name:     "other scope still does not match",
			scope:    "Film",
			contents: "*.mkv",
			root:     false,
			paths:    []string{"Film2/a.mkv", "/Film2/a.mkv", "/", "", "."},
			want:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, diags := ParseIgnore(tc.scope, tc.contents, tc.root)
			if len(diags) > 0 {
				t.Fatalf("unexpected diagnostics: %v", diags)
			}
			for _, p := range tc.paths {
				if got := r.Match(p, tc.dir); got != tc.want {
					t.Errorf("Match(%q, dir=%v) = %v, want %v", p, tc.dir, got, tc.want)
				}
			}
		})
	}
}
