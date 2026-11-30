<div align="center">

# SugotraPDF

**速くて静かな、Windows・Linux 向けの文書リーダー**

PDF · EPUB · MOBI · FB2 · XPS · DjVu · CBZ/CBR · CHM · 画像

[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](COPYING)
![Platform: Windows | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078d4.svg)
[![Release](https://img.shields.io/github/v/release/9ontheq/sugotrapdf?include_prereleases)](https://github.com/9ontheq/sugotrapdf/releases)

[English](readme.md) | 日本語

</div>

---

SugotraPDF は、[SumatraPDF](https://github.com/sumatrapdfreader/sumatrapdf)
の描画エンジンを使った文書リーダーです。C++ のエンジンはそのままに、画面を
Rust（[Tauri 2](https://tauri.app/)）と TypeScript で新しく作っています。

ウィンドウにはページだけ。ツールバーやサイドバーは呼んだときに出て、すべての
操作はコマンドパレット（`Ctrl+K`）から使えます。

## 目次

- [機能](#機能)
- [インストール](#インストール)
- [キーボードショートカット](#キーボードショートカット)
- [ネットワークの利用](#ネットワークの利用)
- [管理者向け](#管理者向け)
- [ソースからのビルド](#ソースからのビルド)
- [ディレクトリ構成](#ディレクトリ構成)
- [コントリビュート](#コントリビュート)
- [ライセンス](#ライセンス)

## 機能

### 読む

- 単ページ・連続・見開き・ブック表示、右から左（漫画）
- 読書モード（通常・セピア・ナイト）、明るさとコントラスト
- タブ、セッション、ワークスペース。前回の位置から再開
- 目次、サムネイル、しおり、全文検索
- 読み上げ、自動スクロール、読書バー、集中モード、プレゼンテーション
- 選んだ文の翻訳をその場に表示（Google、または自分のキーで DeepL）

### 書き込む・編集する

- ハイライト、下線、取り消し線、メモ、テキスト、図形、手書き、スタンプ
- 手書きの署名、ファイル添付、墨消し
- フォーム入力
- ページの整理：並べ替え、回転、削除、抜き出し、PDF の結合

### 書き出す

- 画像（PNG、JPEG）、テキスト、HTML、Word
- 軽量化、パスワードの設定と解除（AES-256）、注釈の焼き込み、透かし、ページ番号
- 注釈一覧（Markdown、CSV）
- 電子書籍・コミック・画像から PDF を作成
- OCR でスキャン文書を検索可能に（Tesseract）

### 電子署名

- Windows の証明書ストアか .pfx／.p12 ファイルの証明書で署名
- 既存の署名欄に署名、または新しく配置
- 署名の状態をツールバーに、署名者と検証結果をサイドバーに表示

### Windows との連携

- プレビュー付きの標準印刷画面
- エクスプローラーのサムネイルとプレビューウィンドウ
- Windows Search の全文インデックス
- どのアプリからでも使える画面の切り取り（切り取った画像をタブで開く）
- GitHub Releases からの自動更新

### その他

- LaTeX の SyncTeX 順・逆検索（主なエディタを自動検出）
- AI アシスタント（任意）：自分の Claude API キーか Claude Code で文書について質問
- SumatraPDF と同じキーボードショートカット。初回起動時に SumatraPDF の設定と履歴を読み込み
- 日本語と英語の UI

## インストール

[Releases](https://github.com/9ontheq/sugotrapdf/releases) から
`SugotraPDF_<version>_x64-setup.exe` をダウンロードして実行してください。

- Windows 10／11（x64）
- ユーザーごとのインストール。管理者権限は不要
- Microsoft Edge WebView2 を使用。無ければインストーラーが取得
- 更新の確認は 1 日 1 回（設定 →「このアプリについて」で停止可）

### Linux

同じく [Releases](https://github.com/9ontheq/sugotrapdf/releases) に x64 版があります：
`.deb`（Debian、Ubuntu）、`.rpm`（Fedora、openSUSE）、`.AppImage`（どのディストリビューションでも可。自動更新あり）。
Windows 専用の機能（印刷画面、エクスプローラー連携、画面の切り取り、証明書ストア）は使えません。

## キーボードショートカット

SumatraPDF のショートカットはそのまま使えます。主なもの：

| キー           | 操作               |
| -------------- | ------------------ |
| `Ctrl+K`       | コマンドパレット   |
| `Ctrl+O`       | 開く               |
| `Ctrl+F`       | 検索               |
| `Ctrl+Shift+S` | 保存               |
| `Ctrl+S`       | 名前を付けて保存   |
| `Ctrl+,`       | 設定               |
| `F8`           | ツールバー         |
| `F12`          | サイドバー         |
| `F11`          | 全画面             |
| `F5`           | プレゼンテーション |

すべてのショートカットは 設定 →「ショートカット」で変えられます。

## ネットワークの利用

SugotraPDF はオフラインで動きます。通信するのは次の場合だけです。

| いつ                                | 接続先                           |
| ----------------------------------- | -------------------------------- |
| 更新の確認（1 日 1 回、停止可）     | github.com                       |
| 選んだ文の翻訳                      | Google または DeepL              |
| 選んだ文の Web 検索                 | 選んだ検索エンジン（ブラウザで） |
| AI アシスタント（設定したときだけ） | api.anthropic.com                |
| OCR（言語ごとの初回のみ）           | github.com（言語データ）         |
| 入力した URL を開くとき             | その URL                         |

利用状況のデータは収集しません。

## 管理者向け

`policy.json` で機能を無効にできます。最初に見つかったものを読みます。

1. `%ProgramData%\SugotraPDF\policy.json`
2. `sugotrapdf.exe` と同じフォルダの `policy.json`

```json
{
  "disable": ["ai", "translate", "file.openUrl"],
  "message": "情報システム部が管理しています"
}
```

`disable` にはコマンド ID かその接頭辞を書きます（`"ai"` で `ai.*` がすべて
無効）。`message` は 設定 →「このアプリについて」に表示されます。

## ソースからのビルド

### 必要なもの

- [Bun](https://bun.sh/)
- [Rust](https://rustup.rs/)（stable）
- [Node.js](https://nodejs.org/)
- Windows：Visual Studio 2022 の C++ ビルドツール、MSVC 版の Rust
- Linux：[Tauri の依存パッケージ](https://tauri.app/start/prerequisites/)（WebKitGTK 4.1、libsoup 3）

### Windows

```sh
# 文書エンジンとエクスプローラー拡張
bun cmd/ng-build.ts -rel core_smoke PdfPreview PdfFilter

# アプリとインストーラー
cd app
npm install
npx tauri build
```

### Linux

Linux 版では Windows 専用の機能は使えません。

```sh
bun cmd/ng-build.ts -linux -rel core_smoke
cd app
npm install
npx tauri build --no-bundle   # app/src-tauri/target/release/sugotrapdf
```

Linux からの Windows インストーラーのクロスビルドとリリース手順は
[app/README.md](app/README.md) にあります。

## ディレクトリ構成

```
app/
  src/          UI（TypeScript）
  src-tauri/    Rust：コマンド、描画スレッド、保存、Windows 連携
src/
  core/         エンジンの C API（Rust から呼ぶ）
  base/         共通処理（文字列、ファイル、アーカイブなど）
  shared/       文書エンジン（PDF、電子書籍、コミック、DjVu など）
  ng/           エンジンが使う周辺処理（設定、フォント、サムネイル）
  previewer/    エクスプローラーのプレビューとサムネイル（PdfPreview.dll）
  ifilter/      Windows Search のフィルター（PdfFilter.dll）
ext/            外部ライブラリ（MuPDF、FreeType、HarfBuzz、Tesseract など）
  patches/      外部ライブラリへの変更
cmd/            ビルドスクリプト（Bun）
```

UI は Rust にページやテキストを要求し、Rust は専用スレッドで
`src/core/CoreApi.h` を通じて C++ エンジンを呼び、描画したタイルを独自
プロトコルで返します。

## コントリビュート

不具合の報告やプルリクエストは
[GitHub](https://github.com/9ontheq/sugotrapdf/issues) へどうぞ。

- TypeScript は Prettier、`src/` の C++ は clang-format で整形してください。
- UI の文字列は日本語で `tr()` に書き、英語は `app/src/locales/en.ts` に追加します。
- `ext/mupdf` を変更したら、`ext/patches/` に対応するパッチも追加してください。

セキュリティの問題は [SECURITY.md](SECURITY.md) を見てください。

## ライセンス

SugotraPDF は [GNU General Public License v3](COPYING) で公開しています。
MuPDF は AGPLv3、一部のコンポーネントは BSD 系のライセンスです
（[COPYING.BSD](COPYING.BSD)）。[AUTHORS](AUTHORS) も参照してください。

SugotraPDF は独立したプロジェクトで、SumatraPDF やその作者とは関係ありません。
