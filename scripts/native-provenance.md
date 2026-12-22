# Native dependency provenance

The SHA-256 pins in `native-deps.json` remain mandatory for downloads in
the installer and build scripts. They are **not** themselves proof of origin.
The separate CI provenance job must pass before any native build or release.

- QPDF: verify the current version's clear-signed checksum manifest and
  detached source-archive signature with the pinned maintainer key. Require
  the exact archive SHA-256 to agree with its GitHub release digest and the
  separately maintained Homebrew formula at `evidenceCommit`.
- HarfBuzz: retain the gzip GitHub source archive (Windows bsdtar has had
  problems with the release's xz archive). Require the exact SHA-256 from the
  Xmake recipe at `evidenceCommit`, verify the annotated upstream tag's
  OpenPGP signature with the pinned key, and require the Git archive's commit
  header to equal the signed tag's commit and the manifest's `sourceCommit`.
  The tag signature is legacy DSA/SHA-1; it is not sufficient on its own.
  The independent SHA-256 remains mandatory. This is not SLSA build
  provenance or a signed checksum manifest from HarfBuzz.
- Both recipe commits must be ancestors of the fixed trusted repository's
  current default branch. The recipes are parsed as data, never executed.
  An unavailable, ambiguous or mismatching recipe, missing signature, changed
  signer or unexpected release format fails closed.
- The existing mozjpeg pin has no independent origin proof in this repository.
  It is frozen rather than automatically re-hashed; any update requires a
  reviewed policy change.
- Native build caches in CI/release are disabled because a restored compiled
  library could bypass download verification. npm caching remains enabled.
  Local source builds still reuse previously built dependencies; remove the
  local `deps` and build/source folders when changing pins locally.

## Current reviewed evidence

| Dependency      | Independent source                                                                                                                 | Upstream signing key fingerprint           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| QPDF 12.4.4     | [Homebrew formula](https://github.com/Homebrew/homebrew-core/blob/d983c16f407b752fbb6d2a35a867aa8224cef218/Formula/q/qpdf.rb)      | `C2C96B10011FE009E6D1DF828A75D10998012C7E` |
| HarfBuzz 15.2.0 | [Xmake recipe](https://github.com/xmake-io/xmake-repo/blob/0e7820890d7cd40bd6cc0fc1295c38e80014be86/packages/h/harfbuzz/xmake.lua) | `2277650A4E8BDFE4B7F6BE419FEE04E5D3531115` |

QPDF documents its signing key in its [verification instructions](https://github.com/qpdf/qpdf/blob/v12.4.4/README.md#verifying-distributions);
the archived public key is from [the maintainer](https://q.ql.org/pubkey.asc).
HarfBuzz's maintainer published his fingerprint in his
[2014 identity proof](https://gist.github.com/behdad/10627382); the public key
was obtained by full fingerprint from [Ubuntu's public keyserver](https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x2277650A4E8BDFE4B7F6BE419FEE04E5D3531115)
and minimally exported, retaining the valid self-certified user IDs needed by
GnuPG versions on GitHub runners. The verifier checks
the full fingerprint in GnuPG's successful signature result, not a short
key ID or mutable GitHub verification badge. Rotation or additional authorized
signers require explicit review of the key and its fingerprint.

QPDF also publishes a Sigstore bundle; this policy uses the officially
supported OpenPGP verification method and independent source digest instead.
Neither release is immutable, so the PDFium immutable-release/SLSA verification
commands cannot be transplanted verbatim.

## Running the checks

Requires Node.js 24 and GnuPG on the verification runner. The npm installer
does not invoke GnuPG and retains its origin and SHA-256 checks.

```sh
npm run test:provenance
npm run verify:provenance
npm run verify:checksums -- --all
```

For CI's rollback protection, pass a trusted previous manifest file with
`--baseline FILE`. CI uses the PR base or previous main commit; release and
canary use reviewed main. The scheduled updater verifies current or candidate
pins before replacing the manifest; a future version absent from the trusted
third-party recipe, a legacy signer rejected by GnuPG, or any verification
failure stops the update. Never work around these failures by hashing the
download itself. Keep automated updates as reviewable pull requests.
