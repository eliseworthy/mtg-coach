# Betta production releases

For every requested production deployment, follow this order.

1. Run `npm test`, `npm run test:worker`, and `npm run build`. Resolve failures before releasing.
2. Review the diff and commit only the intended release files. Keep unrelated local work out of the release.
3. Push the release commit to GitHub and verify that `origin/master` points to the intended commit. Stop if the push fails or the branch has diverged. Never force-push a release.
4. Deploy that same revision from a clean release tree. Follow the README migration instructions when applicable, then run `npm run deploy`.
5. Verify https://bettamtg.com against the release, including changed assets and relevant API responses. Report the commit, Cloudflare version, and verification results. Flag any mismatch between GitHub and production.

Respect requests for local review only. A push alone does not authorize a deployment.
