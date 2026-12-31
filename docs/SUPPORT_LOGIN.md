# Support login (VA access)

A second desk password that opens only the Support queue. The admin password keeps full access.

## Set it up

1. Railway → the desk service → Settings → Networking → Custom domain → add `support.moarbrands.com`.
2. At your DNS provider, add the CNAME record Railway shows (`support` → the Railway target).
3. On the desk (signed in with the admin password): Support → Settings → Support login. Enter a password (8+ characters) and Save. Give that password to your hire.

That's it. Your hire opens https://support.moarbrands.com and signs in. They see only the Support queue and a Sign out link.

## How it works

- `ADMIN_PASSWORD` must be set on the server, or the desk is open to everyone.
- The support password is stored hashed (scrypt) in desk settings. Env `SUPPORT_PASSWORD` is a fallback if none is saved.
- With the support password, the API allows only `/api/cs/*`. It blocks store settings, desk settings, the playbook, undoing changes, and Gmail connect (owner only). See `server/deskAuth.js`.
- It cannot refund. Only the admin login sees the refund button, and the server refuses a refund from the support login (Support → Settings → "VA can refund up to" is 0 by default; 0 = manager only).
- `support.` host only changes what the page shows first. The server check is what protects the rest of the desk.
- To revoke access: Clear the password (or save a new one).
