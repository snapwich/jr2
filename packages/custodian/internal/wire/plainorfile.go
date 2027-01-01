package wire

import (
	"bytes"
	"encoding/json"
	"errors"
)

// PlainOrFile is an entry of a command's argv, or a value of its env: a JSON string, or
// `{"fileAt": "<to>"}`, the full path of a file of `files`. FileAt is empty for a plain one.
type PlainOrFile struct {
	Plain  string
	FileAt string
}

// MarshalJSON writes the one of the two forms that v has.
func (v PlainOrFile) MarshalJSON() ([]byte, error) {
	if v.FileAt != "" {
		return Encode(struct {
			FileAt string `json:"fileAt"`
		}{v.FileAt})
	}
	return Encode(v.Plain)
}

// UnmarshalJSON reads the two forms, and refuses each other one.
func (v *PlainOrFile) UnmarshalJSON(raw []byte) error {
	if bytes.HasPrefix(raw, []byte("{")) {
		var file struct {
			FileAt string `json:"fileAt"`
		}
		if err := Decode(bytes.NewReader(raw), &file); err != nil {
			return err
		}
		if !beneath(file.FileAt) {
			return errors.New("fileAt is not the `to` of a file")
		}
		*v = PlainOrFile{FileAt: file.FileAt}
		return nil
	}
	if !bytes.HasPrefix(raw, []byte(`"`)) {
		return errors.New("it is not a string or a fileAt")
	}
	*v = PlainOrFile{}
	return json.Unmarshal(raw, &v.Plain)
}
