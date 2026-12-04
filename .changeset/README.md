# Changesets

Add a changeset with every change that should reach npm: `npx changeset`.

When changesets reach `main`, the release workflow opens a "Version packages" pull request. Merging it stages the new version on npm, and a maintainer approves it there with 2FA.
