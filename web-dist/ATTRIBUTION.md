# Attribution

This directory is the built frontend of the original Graviton
(https://github.com/zedboii77/graviton) v0.11.0, `packages/web`
(React + Vite) with `@graviton/shared`, vendored unchanged per Master's
direction: keep the UI, rewrite only the backend (in Blood).

Built with `scripts/build-web.sh` from the read-only original checkout
(`GRAVITON_CLEAN_DIST=1`): 30 files, 1.4 MB. To rebuild:

    scripts/build-web.sh ~/workspace/graviton ~/workspace/.tmp-ui-build ./web-dist

Graviton is MIT licensed; see ../LICENSE. The Blood backend serves this
dist at `/` (see CONTRACT.md section 3) via `--web-dir` /
`GRAVITON_WEB_DIR` (default `./web-dist`).
