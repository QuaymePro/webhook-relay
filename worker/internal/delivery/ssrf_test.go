package delivery

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestIsBlockedIP(t *testing.T) {
	cases := []struct {
		ip           string
		allowPrivate bool
		want         bool
	}{
		// loopback
		{"127.0.0.1", false, true},
		{"127.0.0.1", true, false},
		{"127.0.0.1", false, true},
		// RFC1918
		{"10.1.2.3", false, true},
		{"10.1.2.3", true, false},
		{"172.16.0.1", false, true},
		{"172.31.255.255", false, true},
		{"172.32.0.1", false, false},
		{"192.168.1.1", false, true},
		{"192.168.1.1", true, false},
		// CGNAT
		{"100.64.0.1", false, true},
		{"100.127.255.255", false, true},
		{"100.64.0.1", true, false},
		{"100.63.255.255", false, false},
		// metadata / link-local are ALWAYS blocked
		{"169.254.169.254", false, true},
		{"169.254.169.254", true, true},
		{"169.254.170.2", true, true},
		{"169.254.1.1", true, true},
		{"100.100.100.200", true, true},
		// unspecified / this network
		{"0.0.0.0", false, true},
		{"0.0.0.0", true, true},
		{"0.1.2.3", true, true},
		// multicast / broadcast
		{"224.0.0.1", false, true},
		{"224.0.0.1", true, true},
		{"255.255.255.255", true, true},
		// public
		{"8.8.8.8", false, false},
		{"8.8.8.8", true, false},
		{"93.184.216.34", false, false},
		{"172.15.0.1", false, false},
		// IPv6
		{"::1", false, true},
		{"::1", true, false},
		{"::", false, true},
		{"::", true, true},
		{"fe80::1", false, true},
		{"fe80::1", true, true},
		{"fc00::1", false, true},
		{"fc00::1", true, false},
		{"fd12:3456::1", false, true},
		{"fd12:3456::1", true, false},
		{"fd00:ec2::254", false, true},
		{"fd00:ec2::254", true, true},
		{"ff02::1", false, true},
		{"ff02::1", true, true},
		{"2606:4700:4700::1111", false, false},
		// IPv4-mapped IPv6
		{"::ffff:127.0.0.1", false, true},
		{"::ffff:127.0.0.1", true, false},
		{"::ffff:169.254.169.254", true, true},
		{"::ffff:10.0.0.1", false, true},
		// garbage
		{"not-an-ip", false, true},
		{"not-an-ip", true, true},
	}

	for _, tc := range cases {
		ip := net.ParseIP(tc.ip)
		if tc.ip == "not-an-ip" {
			ip = nil
		}
		if got := isBlockedIP(ip, tc.allowPrivate); got != tc.want {
			t.Errorf("isBlockedIP(%q, allowPrivate=%v) = %v, want %v", tc.ip, tc.allowPrivate, got, tc.want)
		}
	}
}

func TestValidateURL(t *testing.T) {
	cases := []struct {
		name         string
		raw          string
		allowPrivate bool
		wantErr      error
	}{
		{"ftp scheme", "ftp://example.com/hook", false, ErrInvalidURL},
		{"file scheme", "file:///etc/passwd", false, ErrInvalidURL},
		{"gopher scheme", "gopher://127.0.0.1:6379/_INFO", false, ErrInvalidURL},
		{"empty", "", false, ErrInvalidURL},
		{"no host", "http:///path", false, ErrInvalidURL},
		{"credentials", "http://user:pass@93.184.216.34/hook", false, ErrInvalidURL},
		{"public ip literal", "https://93.184.216.34/hook", false, nil},
		{"metadata ip literal", "http://169.254.169.254/latest/meta-data/", false, ErrSSRFBlocked},
		{"metadata ip literal dev", "http://169.254.169.254/latest/meta-data/", true, ErrSSRFBlocked},
		{"ecs metadata", "http://169.254.170.2/v2/credentials", true, ErrSSRFBlocked},
		{"alibaba metadata", "http://100.100.100.200/latest/meta-data/", true, ErrSSRFBlocked},
		{"loopback blocked", "http://127.0.0.1:4000/hook", false, ErrSSRFBlocked},
		{"loopback allowed in dev", "http://127.0.0.1:4000/hook", true, nil},
		{"localhost blocked by dns", "http://localhost:4000/hook", false, ErrSSRFBlocked},
		{"localhost allowed in dev", "http://localhost:4000/hook", true, nil},
		{"private ip blocked", "http://10.0.0.5/hook", false, ErrSSRFBlocked},
		{"private ip allowed in dev", "http://10.0.0.5/hook", true, nil},
		{"ipv6 loopback blocked", "http://[::1]:4000/hook", false, ErrSSRFBlocked},
		{"ipv6 loopback allowed in dev", "http://[::1]:4000/hook", true, nil},
		{"ipv6 link-local always blocked", "http://[fe80::1]/hook", true, ErrSSRFBlocked},
		{"unresolvable", "https://does-not-exist.invalid/hook", false, ErrInvalidURL},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateURL(tc.raw, tc.allowPrivate)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("ValidateURL(%q) unexpected error: %v", tc.raw, err)
				}
				return
			}
			if err == nil {
				t.Fatalf("ValidateURL(%q) = nil, want %v", tc.raw, tc.wantErr)
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("ValidateURL(%q) = %v, want errors.Is(%v)", tc.raw, err, tc.wantErr)
			}
		})
	}
}

func TestSSRFSafeClientBlocksLoopbackAtDial(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	// allowPrivate=false: the Control hook must reject the resolved 127.0.0.1 at dial time.
	client := NewSSRFSafeClient(2*time.Second, false)
	req, err := http.NewRequest(http.MethodPost, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Do(req); err == nil {
		t.Fatal("expected loopback dial to be blocked")
	} else if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked, got: %v", err)
	}
	if calls != 0 {
		t.Fatalf("server should never have been reached, got %d calls", calls)
	}

	// allowPrivate=true (dev/e2e): loopback is allowed.
	devClient := NewSSRFSafeClient(2*time.Second, true)
	resp, err := devClient.Post(srv.URL, "application/json", nil)
	if err != nil {
		t.Fatalf("dev client should reach loopback server: %v", err)
	}
	_ = resp.Body.Close()
	if calls != 1 {
		t.Fatalf("expected 1 call after dev request, got %d", calls)
	}
}

func TestSSRFSafeClientRevalidatesRedirects(t *testing.T) {
	// A dev-allowed server redirects to the cloud metadata IP. Even in dev the
	// redirect target must be rejected (always-blocked range).
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer redirector.Close()

	client := NewSSRFSafeClient(2*time.Second, true)
	resp, err := client.Post(redirector.URL, "application/json", nil)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatal("expected redirect to metadata IP to be blocked")
	}
	if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked from redirect validation, got: %v", err)
	}
}
