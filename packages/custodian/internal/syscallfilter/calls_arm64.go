package syscallfilter

// foreignCalls gives the calls of amd64's two other ABIs, which arm64 does not have. arm64 has a 32-bit ABI too, and
// only a 32-bit program can use it: this program cannot try it, and the filter refuses each call of such a program.
func foreignCalls() []Call {
	why := "arm64 does not have this call"
	return []Call{{CallSocketcall32, Untried, why}, {CallSocket32, Untried, why}, {CallX32, Untried, why}}
}
