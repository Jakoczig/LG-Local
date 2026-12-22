# Releasing (maintainers)

## Before the first public release

- [ ] Add a `LICENSE` file (open-source license of the maintainer's choice) and
      mention it in the README. Without one the code is not legally reusable,
      and the Homebrew catalogue places packages by license.
- [ ] Enable **private vulnerability reporting** in the repository settings
      (referenced by `SECURITY.md`).
- [ ] Keep compatibility **Partial** unless the complete
      [B6 hardware checklist](B6-TESTING.md) has been run on the release build.

## Each release

1. All CI jobs green on the release commit (tests on Node 18/20/22, UI test,
   reproducible build).
2. Versions agree: `app/appinfo.json`, `service/package.json`,
   `service/lib/system.js`, `service/service.js`, `app/index.html` and the
   `CHANGELOG.md` heading (`build.py` and the tests enforce this).
3. Build from a clean checkout of the commit:

   ```sh
   SOURCE_DATE_EPOCH=0 python3 build.py
   cat dist/org.localmode.tv_<version>_all.ipk.sha256
   ```

   The hash must equal the CI `build` job's output and the release notes.
4. Run the smoke test on a physical TV with exactly that IPK.
5. Tag the commit (`v<version>`), create the GitHub release with the notes from
   `docs/release-notes/`, and attach the `.ipk` and `.ipk.sha256` files.

## Homebrew Channel catalogue

Submission happens through a pull request to the webOS Homebrew Project's
[apps repository](https://github.com/webosbrew/apps-repo). Check its current
contribution guide; at the time of writing a submission consists of:

- a package entry (title, icon URL, category, description, and a URL to a
  release manifest);
- a manifest JSON published with each release, giving the app id, version,
  type, title, description, icon, source URL, `rootRequired: true`, the IPK
  URL and the IPK's SHA-256.

Points to address in the submission:

- **Root required** and a **one-time SSH command** (`setup.sh`) are needed
  after every install and upgrade; the description must say so and link to
  `docs/INSTALL.md`.
- Local Mode asks the Homebrew Channel to elevate its own service; reviewers
  may want to see `service/service.js` (exact caller check, method allowlist)
  and `docs/DESIGN.md#security-model`.
- The app id `org.localmode.tv` is kept for upgrade compatibility with
  existing installs; changing it would require a migration.
- State the boot-time privacy gap in the catalogue description, as in the
  README.
