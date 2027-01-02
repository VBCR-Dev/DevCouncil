package verify

import (
	"strings"
	"testing"

	"github.com/bharathvbcr/DevCouncil/backend/go_orchestrator/dc/dcverify"
)

// dcverify scans the whole diff — its secret gate exists to see credentials —
// but a line it quotes from a secret path does not travel on in the gap.
func TestRigorEvidenceFromASecretPathIsWithheld(t *testing.T) {
	gaps := gapsFromFindings("T-SECRET", []dcverify.Finding{
		{Gate: dcverify.GateStubDetection, Severity: "blocking", Path: "secrets/prod.py", Line: 3,
			Evidence: "raise NotImplementedError('hunter2')", Message: "added a placeholder"},
		{Gate: dcverify.GateStubDetection, Severity: "blocking", Path: "src/a.py", Line: 4,
			Evidence: "raise NotImplementedError()", Message: "added a placeholder"},
	})
	if len(gaps) != 2 {
		t.Fatalf("want two gaps, got %+v", gaps)
	}
	if got := strings.Join(gaps[0].Evidence, "\n"); strings.Contains(got, "hunter2") ||
		!strings.Contains(got, "withheld: secret_path") || !strings.Contains(got, "secrets/prod.py:3") {
		t.Errorf("secret-path evidence was not withheld: %q", got)
	}
	if got := strings.Join(gaps[1].Evidence, "\n"); !strings.Contains(got, "NotImplementedError()") {
		t.Errorf("ordinary evidence was lost: %q", got)
	}
}
