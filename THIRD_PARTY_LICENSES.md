# サードパーティライセンス

[日本語](THIRD_PARTY_LICENSES.md) | [English](THIRD_PARTY_LICENSES.en.md)

sabakan自体はMIT Licenseです（[LICENSE](LICENSE) 参照）。配布する単体バイナリには以下のサードパーティコンポーネントが同梱されており、それぞれ固有のライセンスの下にあります。著作権表示は各パッケージ内に再掲されており、このファイルはバイナリ再配布のための索引です。

## sabakan-portal バイナリ

| コンポーネント | ライセンス | 著作権 |
|---|---|---|
| [React](https://github.com/facebook/react) | MIT | Meta Platforms, Inc. and affiliates |
| [React DOM](https://github.com/facebook/react) | MIT | Meta Platforms, Inc. and affiliates |
| [Scheduler](https://github.com/facebook/react)（Reactの依存） | MIT | Meta Platforms, Inc. and affiliates |
| [xterm.js](https://github.com/xtermjs/xterm.js)（`@xterm/xterm`、`@xterm/addon-fit`） | MIT | The xterm.js authors; SourceLair Private Company; Christopher Jeffrey |
| [Bun](https://github.com/oven-sh/bun) ランタイム（`bun build --compile` で埋め込み） | MIT | Oven (Bun) contributors |

## sabakan-guard バイナリ

| コンポーネント | ライセンス | 著作権 |
|---|---|---|
| [Bun](https://github.com/oven-sh/bun) ランタイム（`bun build --compile` で埋め込み） | MIT | Oven (Bun) contributors |

ビルド時のみ使うツール（Vite、TypeScript、型定義）は配布バイナリに含まれません。

ポータルのアイコン（`packages/portal/public/icons/icon.svg`）はこのプロジェクトのために作成されたオリジナル作品で、プロジェクトのライセンスが適用されます。
