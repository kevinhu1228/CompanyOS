package templates

import (
	"bytes"
	"html/template"
	"net/url"
	"os"
	"strings"
	"testing"
)

// Mail scanners open every link in an email before its recipient does. Every
// auth template must link to the web app's /auth/email-link page, which spends
// nothing until its button is clicked, and never to .ConfirmationURL, which
// spends the token on GET (apps/web/src/lib/auth/email-link.ts).
func TestEveryTemplateLinksToTheEmailLinkPage(t *testing.T) {
	for file, kind := range map[string]string{
		"confirmation.html": "signup",
		"magic_link.html":   "magiclink",
		"recovery.html":     "recovery",
		"invite.html":       "invite",
		"email_change.html": "email_change",
	} {
		source, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(source), ".ConfirmationURL") {
			t.Fatalf("%s links to .ConfirmationURL, which spends the token on GET", file)
		}
		tpl, err := template.New(file).Parse(string(source))
		if err != nil {
			t.Fatal(err)
		}
		for _, target := range []string{
			"https://app.example.test/auth/callback",
			"https://app.example.test/auth/callback?returnUrl=%2Fworkspaces&terms_accepted=true",
			"https://app.example.test/auth/mobile/callback?mobile_callback=1&state=s&browser_binding=b",
			"https://app.example.test/auth/reset-password",
			"kortix://auth/callback?state=native-state",
			"",
		} {
			t.Run(file+" "+target, func(t *testing.T) {
				var b bytes.Buffer
				err := tpl.Execute(&b, map[string]string{
					"SiteURL":         "https://app.example.test",
					"RedirectTo":      target,
					"TokenHash":       "pkce_synthetic-hash",
					"Token":           "123456",
					"Email":           "person@example.test",
					"ConfirmationURL": "https://auth.example.test/verify?token=synthetic",
				})
				if err != nil {
					t.Fatal(err)
				}
				rendered := b.String()
				start := strings.Index(rendered, `href="`) + 6
				end := strings.Index(rendered[start:], `"`) + start
				link, err := url.Parse(strings.ReplaceAll(rendered[start:end], "&amp;", "&"))
				if err != nil {
					t.Fatal(err)
				}
				q := link.Query()
				if link.Scheme+"://"+link.Host != "https://app.example.test" || link.Path != "/auth/email-link" ||
					q.Get("token_hash") != "pkce_synthetic-hash" || q.Get("type") != kind || q.Get("redirect_to") != target {
					t.Fatalf("link = %s", link)
				}
				// The browser that asked for the email continues without a
				// click only when the link names its recipient.
				wantEmail := kind == "signup" || kind == "magiclink" || kind == "recovery"
				if (q.Get("email") == "person@example.test") != wantEmail {
					t.Fatalf("%s: email = %q", file, q.Get("email"))
				}
			})
		}
	}
}
