package pushkind

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/snapwich/jr2/effector/internal/gitclean"
)

// ADR-0053, ADR-0068: the Effector of a Custodian runs the git-lfs that its own image holds. The
// `effector` container mounts no /opt/jr2, so DefaultGitLFS is the path where
// deploy/effector/Dockerfile copies git-lfs, in a folder of gitclean.Path.
func TestDefaultGitLFSIsTheEffectorImagesOwn(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "effector", "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	copies := regexp.MustCompile(`(?m)^COPY\s.*\s(\S*/git-lfs)\s*$`).FindAllStringSubmatch(string(b), -1)
	if len(copies) != 1 {
		t.Fatalf("deploy/effector/Dockerfile copies git-lfs %d times, want 1", len(copies))
	}
	if got := copies[0][1]; got != DefaultGitLFS {
		t.Fatalf("the Effector's image holds git-lfs at %s, but DefaultGitLFS is %s", got, DefaultGitLFS)
	}
	if !slices.Contains(strings.Split(gitclean.Path, ":"), filepath.Dir(DefaultGitLFS)) {
		t.Fatalf("%s is not in a folder of gitclean.Path %s", DefaultGitLFS, gitclean.Path)
	}
}
