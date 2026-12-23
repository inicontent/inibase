# Security Policy

## Supported versions

Security fixes are released on the latest version series. Please upgrade
to the latest release before reporting an issue, in case it is already
fixed.

## Reporting a vulnerability

Please report vulnerabilities privately — **do not open a public issue**:

- By e-mail to the maintainer: karim.amahtil@gmail.com
- Or via GitHub private vulnerability reporting, if enabled for this
  repository (Security → Report a vulnerability)

Please include:

- Affected version(s) and environment (Node.js version, platform)
- A minimal reproduction (PoC code or steps)
- The impact you observed, and a suggested fix if you have one

Reports are acknowledged on a best-effort basis. Once a fix is released,
the issue is published as a GitHub Security Advisory with a CVE ID
requested, and reporters are credited unless they prefer to remain
anonymous. Please keep the report private until the fix is released.

## Scope notes

Available-only denial of service through crafted input values is in
scope when a documented field type or exported validation helper is
used on externally supplied data (for example a field of type `html`
storing user-submitted content). Applications should still apply
length limits to untrusted input as defence in depth.
