# Third-party licenses

[日本語](THIRD_PARTY_LICENSES.md) | [English](THIRD_PARTY_LICENSES.en.md)

sabakan itself is licensed under the MIT License (see [LICENSE](LICENSE)).
The distributed single binaries bundle the following third-party components,
each under its own license. Copyright notices are reproduced in the
respective packages; this file is an index for binary redistribution.

## sabakan-portal binary

| Component | License | Copyright |
|---|---|---|
| [React](https://github.com/facebook/react) | MIT | Meta Platforms, Inc. and affiliates |
| [React DOM](https://github.com/facebook/react) | MIT | Meta Platforms, Inc. and affiliates |
| [Scheduler](https://github.com/facebook/react) (React dependency) | MIT | Meta Platforms, Inc. and affiliates |
| [xterm.js](https://github.com/xtermjs/xterm.js) (`@xterm/xterm`, `@xterm/addon-fit`) | MIT | The xterm.js authors; SourceLair Private Company; Christopher Jeffrey |
| [Bun](https://github.com/oven-sh/bun) runtime (embedded by `bun build --compile`) | MIT | Oven (Bun) contributors |

## sabakan-guard binary

| Component | License | Copyright |
|---|---|---|
| [Bun](https://github.com/oven-sh/bun) runtime (embedded by `bun build --compile`) | MIT | Oven (Bun) contributors |

Build-time-only tools (Vite, TypeScript, type definitions) are not included
in the distributed binaries.

The portal icon (`packages/portal/public/icons/icon.svg`) is an original
work created for this project and is covered by the project license.
