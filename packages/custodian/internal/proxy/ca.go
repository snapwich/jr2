package proxy

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// Validity is how long the Sandbox's CA and its leaves are valid. A Sandbox lives far less long;
// a new Custodian pod serves no old Sandbox (ADR-0021).
const Validity = 365 * 24 * time.Hour

// placeholderName is the one name that the CA permits when the Sandbox has no Intercepted host. An
// empty list of permitted names would permit each name, so the list is never empty. The name is
// under `.invalid`, which no public name can be (RFC 6761).
const placeholderName = "no-intercepted-host.invalid"

// CA is the Sandbox's CA: its certificate, and one leaf for each Intercepted host. It has no key:
// the key signed the leaves and was dropped (ADR-0059).
type CA struct {
	CertPEM []byte
	leaves  map[string]*tls.Certificate
}

// Leaf is the leaf of one name, or nil.
func (c *CA) Leaf(name string) *tls.Certificate { return c.leaves[name] }

// constraints are the name constraints of the CA: each name is permitted, and the names below it
// are excluded unless another name of the list is below it, because an exclusion of them would
// also exclude that lower name (ADR-0059). Each address is excluded.
func constraints(names []string) (permitted, excluded []string) {
	permitted = slices.Clone(names)
	if len(permitted) == 0 {
		permitted = []string{placeholderName}
	}
	slices.Sort(permitted)
	for _, n := range permitted {
		hasLower := false
		for _, m := range permitted {
			if below(m, n) {
				hasLower = true
			}
		}
		if !hasLower {
			excluded = append(excluded, "."+n)
		}
	}
	return permitted, excluded
}

// newCA makes a CA for names and one leaf for each name. It gives the key back to a test alone;
// OpenCA drops it.
func newCA(names []string, now time.Time) (*CA, *ecdsa.PrivateKey, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	permitted, excluded := constraints(names)
	_, all4, _ := net.ParseCIDR("0.0.0.0/0")
	_, all6, _ := net.ParseCIDR("::/0")
	tmpl := &x509.Certificate{
		SerialNumber:                serial(),
		Subject:                     pkix.Name{CommonName: "jr2 Sandbox CA"},
		NotBefore:                   now.Add(-time.Hour),
		NotAfter:                    now.Add(Validity),
		IsCA:                        true,
		BasicConstraintsValid:       true,
		MaxPathLenZero:              true,
		KeyUsage:                    x509.KeyUsageCertSign,
		PermittedDNSDomainsCritical: true,
		PermittedDNSDomains:         permitted,
		ExcludedDNSDomains:          excluded,
		ExcludedIPRanges:            []*net.IPNet{all4, all6},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	caCert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	ca := &CA{CertPEM: certPEM, leaves: map[string]*tls.Certificate{}}
	for _, n := range names {
		leaf, err := issue(caCert, key, n, now)
		if err != nil {
			return nil, nil, err
		}
		ca.leaves[n] = leaf
	}
	return ca, key, nil
}

func serial() *big.Int {
	n, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	return n
}

// issue makes the leaf of one name: never a wildcard, never an address.
func issue(ca *x509.Certificate, caKey *ecdsa.PrivateKey, name string, now time.Time) (*tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial(),
		Subject:      pkix.Name{CommonName: name},
		DNSNames:     []string{name},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     ca.NotAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	return &tls.Certificate{Certificate: [][]byte{der, ca.Raw}, PrivateKey: key}, nil
}

// OpenCA gives the CA of dir. At the first start dir holds no `ca.crt`: it makes the CA and each
// leaf, writes them, and drops the CA's key, which it never writes. At a restart of the container
// it reads them again. A name with no leaf there is an error: no key can sign a new leaf, and a
// Sandbox's Intercepted hosts do not change while it lives (ADR-0059).
func OpenCA(dir string, names []string) (*CA, error) {
	if dir == "" {
		return nil, fmt.Errorf("%s is not set: it names the folder where proxy keeps the Sandbox's CA", EnvKeyDir)
	}
	caFile := filepath.Join(dir, "ca.crt")
	if pemBytes, err := os.ReadFile(caFile); err == nil {
		ca := &CA{CertPEM: pemBytes, leaves: map[string]*tls.Certificate{}}
		for _, n := range names {
			leaf, err := tls.LoadX509KeyPair(filepath.Join(dir, "leaf-"+n+".crt"), filepath.Join(dir, "leaf-"+n+".key"))
			if err != nil {
				return nil, fmt.Errorf("%s holds no leaf for %s, and the CA's key is gone: "+
					"a new Intercepted host needs a new Custodian (ADR-0059)", dir, n)
			}
			ca.leaves[n] = &leaf
		}
		return ca, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("%s cannot be read: %v", caFile, err)
	}
	ca, _, err := newCA(names, time.Now())
	if err != nil {
		return nil, fmt.Errorf("the Sandbox's CA cannot be made: %v", err)
	}
	for n, leaf := range ca.leaves {
		var certPEM []byte
		for _, der := range leaf.Certificate {
			certPEM = append(certPEM, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})...)
		}
		keyDER, err := x509.MarshalPKCS8PrivateKey(leaf.PrivateKey)
		if err != nil {
			return nil, err
		}
		if err := writeAtomic(filepath.Join(dir, "leaf-"+n+".crt"), certPEM); err != nil {
			return nil, err
		}
		keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
		if err := writeAtomic(filepath.Join(dir, "leaf-"+n+".key"), keyPEM); err != nil {
			return nil, err
		}
	}
	// ca.crt last: its presence says that each leaf is written.
	if err := writeAtomic(caFile, ca.CertPEM); err != nil {
		return nil, err
	}
	return ca, nil
}

func writeAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return fmt.Errorf("%s cannot be written: %v", path, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("%s cannot be written: %v", path, err)
	}
	return nil
}
