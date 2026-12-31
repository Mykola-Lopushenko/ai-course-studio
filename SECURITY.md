# Security

This project is in active development and has not completed production release validation. Do not deploy it as is.

## Configuration safeguards

- The backend does not start unless `NODE_ENV` is set to `development`, `test` or `production`.
- With `NODE_ENV=production` it does not start if `SESSION_SECRET` is missing, is the published development default, looks
  like a placeholder, or has fewer than 32 characters.
- The credential-free mock sign-in needs `NODE_ENV=development` and `DEV_MOCK_AUTH_ENABLED=true` together, and is refused in
  production. Never expose a development server to a network you do not control.

## Known limitations

- Request bodies of up to 35 MB are parsed before authentication, and only the authentication routes are rate limited.
- The API sets no security headers of its own and does not configure a trusted proxy.
- Some dependencies have open advisories whose fixes need a major version upgrade. Run `npm audit` for the current list.

## Reporting a vulnerability

Report privately through the repository's Security tab where that is available. Do not open a public issue and do not
include real credentials or personal data.
