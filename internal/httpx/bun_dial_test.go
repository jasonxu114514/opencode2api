package httpx

import (
	"testing"

	utls "github.com/refraction-networking/utls"
)

// TestBunClientHelloSignatureAlgorithms pins the captured signature_algorithms
// extension: 11 schemes in wire order, with the two BoringSSL-specific ones
// (0x0807 and 0x0603) between PKCS1WithSHA512 (0x0601) and PKCS1WithSHA1
// (0x0201).
func TestBunClientHelloSignatureAlgorithms(t *testing.T) {
	var extension *utls.SignatureAlgorithmsExtension
	for _, candidate := range bunClientHello().Extensions {
		if algorithms, ok := candidate.(*utls.SignatureAlgorithmsExtension); ok {
			if extension != nil {
				t.Fatal("bunClientHello has more than one signature_algorithms extension")
			}
			extension = algorithms
		}
	}
	if extension == nil {
		t.Fatal("bunClientHello has no signature_algorithms extension")
	}
	want := []utls.SignatureScheme{
		0x0403, // ECDSAWithP256AndSHA256
		0x0804, // PSSWithSHA256
		0x0401, // PKCS1WithSHA256
		0x0503, // ECDSAWithP384AndSHA384
		0x0805, // PSSWithSHA384
		0x0501, // PKCS1WithSHA384
		0x0806, // PSSWithSHA512
		0x0601, // PKCS1WithSHA512
		0x0807,
		0x0603,
		0x0201, // PKCS1WithSHA1
	}
	got := extension.SupportedSignatureAlgorithms
	if len(got) != len(want) {
		t.Fatalf("signature algorithms = %#v, want %d schemes", got, len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("signature algorithm %d = %#x, want %#x (got %#v)", i, got[i], want[i], got)
		}
	}
}
