package web

import (
	"embed"
	"io/fs"
)

//go:embed index.html join.html print.html static
var FS embed.FS

// Static returns the embedded static asset subtree.
func Static() fs.FS {
	sub, err := fs.Sub(FS, "static")
	if err != nil {
		panic(err)
	}
	return sub
}
