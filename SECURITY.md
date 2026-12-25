# Security Policy

[English](SECURITY.md) | [日本語](SECURITY.ja.md)

## Premise (important)

sabakan is designed on the premise that it is **reachable only from
within a trusted network**.

- **sabakan-portal has no login authentication.** Anyone who can reach
  it can operate within the scope of features enabled in the config.
  Dangerous features such as the web terminal, file writes, service
  operations, and reboot are all disabled by default (opt-in), but if
  you enable them and run as root, anyone who can reach it can perform
  root-equivalent operations.
- The default bind is `127.0.0.1`. Only specify `bind = "auto"` or a
  concrete IP when opening it to a trusted network such as a Tailscale
  tailnet. **Never expose it directly to a public network (the internet).**
- Origin / Host allowlists and a CSRF guard are mandatory as
  countermeasures against browser-based CSRF / DNS rebinding, but they
  are not a substitute for restricting network reachability.
- **sabakan-guard actions (restart, log truncation, etc.) are disabled
  by default.** Start with dry-run (detection only), verify the
  verdicts, and enable actions step by step.
- Pass secrets such as webhook URLs via environment variables
  (`SABAKAN_PORTAL_WEBHOOK_URL` / `SABAKAN_GUARD_WEBHOOK_URL`, etc.) or
  files with 0600 permissions, never in the config file (TOML). Secrets
  written in TOML are ignored.
- Portal self-update replaces the binary only when the source URL
  declared in the config (https required) and SHA-256 match. With no
  declaration, nothing is fetched.

## Reporting a vulnerability

If you find a vulnerability, please report it via GitHub's
**Security Advisories (Private vulnerability reporting)** instead of a
public issue. Reports are accepted only through this route.

Include reproduction steps, impact, and the affected version (portal /
guard separately). Please do not disclose details until a fix is published.

## Supported versions

Only the latest release is supported. Portal and guard are versioned
separately (see `packages/portal/CHANGELOG.md` /
`packages/guard/CHANGELOG.md`).
