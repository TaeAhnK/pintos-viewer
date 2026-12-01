# Third-party assets

- v86 npm package: `0.5.494` (internal version `0.5.494+g3d290f2`).
- Source: https://github.com/copy/v86/tree/3d290f2fcdde31e41a70374fc87fc6ba19bc6849
- Package: https://registry.npmjs.org/v86/-/v86-0.5.494.tgz
- v86 license: BSD-2-Clause; see `LICENSE`.
- `seabios.bin` and `vgabios.bin`: copied from the same v86 commit's `bios/` directory. Its build script selects SeaBIOS `rel-1.16.2`.
- SeaBIOS source: https://git.seabios.org/seabios.git (tag `rel-1.16.2`).
- BIOS license: see `COPYING.LESSER` and upstream source file notices. The original build script is included as `fetch-and-build-seabios.sh`.
- `manifest.json` records source revision and SHA-256 hashes of the supplied files.

The runtime files are served locally; this page does not depend on a CDN.
