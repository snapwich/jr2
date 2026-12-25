package instancecache

// Names that more than one place of the cache writes: a subcommand, a value of git's config, a
// hash, a volume, a command of git's protocol v2, a port.
const (
	// cmdServe is the subcommand that serves the cache.
	cmdServe = "serve"
	// gitFalse and gitNever are values of git's config.
	gitFalse = "false"
	gitNever = "never"
	// gitConfigCmd is git's subcommand `config`.
	gitConfigCmd = "config"
	// hashSHA256 is the hash of an LFS object and of a sha256 repository.
	hashSHA256 = "sha256"
	// volConfig is the cache's ConfigMap volume; volCache is its claim and that claim's volume.
	volConfig = "config"
	volCache  = "cache"
	// v2LsRefs and v2Fetch are the two commands of git's protocol v2 that the cache serves.
	v2LsRefs = "ls-refs"
	v2Fetch  = "fetch"
	// portNameHTTP is the name of the cache's one port.
	portNameHTTP = "http"
)
