# TabPage Renamer v1.2.0

ファイル名／フォルダ名を一括リネームするローカル Web アプリです。
Node.js だけで動作し、npm パッケージは不要です。

### English summary

Local bulk file/folder renamer (sequential numbering and find-and-replace).
Requires Node.js 18+ on macOS or Windows (Linux is not supported: the native
file picker is unavailable there). Unzip/clone into a writable folder, then
run `Start.command` (macOS) or `Start.bat` (Windows) and open
`http://127.0.0.1:8767`. To remove it, run `Stop.command`/`Stop.bat` **before**
deleting the folder. The port can be changed with `TPR_PORT=9000` / `node server.js 9000`.

## 動作環境

- macOS / Windows のみ対応（Linux では OS のファイル選択ダイアログが使えません）
- Node.js 18 以降（https://nodejs.org からインストール。npm パッケージは不要です）
- モダンブラウザ（Chrome / Edge などの最新版推奨）
- アプリのフォルダは**書き込み可能な通常のフォルダ**に置いてください（`Program Files` 等の書込みできない場所や、クラウド同期フォルダではサーバの動作ファイル `server.pid` / `server.port` が書けません）

## 起動

- macOS: `Start.command` をダブルクリック（停止は `Stop.command`）
- Windows: `Start.bat` をダブルクリック（停止は `Stop.bat`）
- 手動: `node server.js` を実行し、表示された URL（既定 `http://127.0.0.1:8767`）をブラウザで開く

`Start.command` / `Start.bat` を初回に実行すると、サーバが常駐サービスとして登録されます。ブラウザを閉じても、Mac / Windows を再起動しても同じ URL で開けます。停止したいときだけ `Stop.command` / `Stop.bat` を実行してください（macOS は LaunchAgent、Windows はログオン時タスクを解除します）。

ブラウザからローカルディスクを操作するため、必ず同梱のサーバ経由で開いてください（`index.html` を直接開くとファイル操作はできません）。

### macOS で `Start.command` が開けないとき

GitHub の ZIP をダウンロードして解凍した場合、macOS の Gatekeeper（悪意あるソフトウェアの確認）でダブルクリックが止められることがあります。その場合は次のいずれかを行ってください。

- `Start.command` を右クリック（Control＋クリック）して「開く」を選ぶ
- ターミナルで: `xattr -d com.apple.quarantine Start.command Stop.command`、および `chmod +x Start.command Stop.command`

### ポートを変更する

既定ポート 8767 が他のアプリと競合する場合は変更できます（常駐登録時にも引き継がれます）。

- macOS: `TPR_PORT=9000 ./Start.command`、手動は `TPR_PORT=9000 node server.js`
- Windows: PowerShell で `$env:TPR_PORT=9000; .\Start.bat`、手動は `node server.js 9000`
- ポートは `server.js` への引数でも指定できます: `node server.js 9000`

同じ PC にこのアプリのコピーは1つだけ常駐できます（ポートと常駐登録が固定のため）。フォルダを移動・改名した場合は、移動先で `Start.command` / `Start.bat` を再実行すれば常駐登録が新しい場所に更新されます。

## 更新する

1. `Stop.command` / `Stop.bat` でサーバを停止する（常駐中のサーバは旧コードのまま動き、新旧が混在するため）
2. `git pull` するか、新しい ZIP と差し替える
3. `Start.command` / `Start.bat` を再実行する

## アンインストールする

**フォルダを消す前に**、必ず `Stop.command` / `Stop.bat` を実行してください。先に `Stop` しないと、LaunchAgent（macOS: `~/Library/LaunchAgents/com.tabpagerenamer.server.plist`）やログオンタスク（Windows:「TabPage Renamer」）が残り、消えたサーバを起動しようとし続けます。Stop で常駐を解除してからフォルダを削除してください。

## 使い方

1. **処理モード**（連番／置換）を選びます。
2. **リネーム対象の種類**（ファイル名／フォルダ名）を選びます。切り替えるとリストはクリアされます。
3. **リネームする範囲**（名前のみ／拡張子のみ／名前＆拡張子）を選びます。
4. モードに応じた設定を入力します。
   - 連番: 「連番の設定1」（前テキスト、後テキスト）と右側の「連番の設定2」（開始番号、桁数、ステップ数）
   - 置換: 「置換の設定」（置換前テキスト、置換後テキスト。すべての出現を置換）
5. **追加** ボタンを押すと OS のファイルブラウザが開き、対象の種類に応じてファイル／フォルダを複数選択できます。リネームボックスへドラッグ＆ドロップすることもできます。
   - ファイルとフォルダの混在はできません。
   - 外部からドロップした項目は、まず基準フォルダ（ツリーで選択中のフォルダ）からの相対パスで解決します。見つからない場合は、ファイル名・サイズ・更新日時をもとにサーバがディスク内を検索して実パスを特定します（フォルダ選択ダイアログは開きません）。同名の候補が複数あるときは、一致した項目の一覧から選べます。
6. 左ペイン（リネーム前）／右ペイン（リネーム後）を確認します。行をドラッグすると順序を入れ替えられ、連番はこの順序で振られます。中央の区切り線を左右にドラッグ（または区切り線にフォーカスして左右キー）するとペイン幅を変更できます。
7. **処理開始** でディスク上の名前を変更します。**クリア** を押す、または処理が完了するとリストのみクリアされ、各种設定は保持されます。メニューバーの「元に戻す／やり直し」で直近のリネームを取り消し／再実行できます。

## 画面構成

- タイトルバー: 言語、テーマ
- メニューバー: サイドバーの開閉、フォルダーツリーの更新
- 左サイドパネル: フォルダーツリー。同じ階層では 1 つのフォルダだけが開きます。クリックで選択、Cmd/Ctrl＋クリックで複数選択、Shift＋クリックで範囲選択（Finder と同じ操作）。選択した複数項目をまとめてリネームボックスへドラッグ、またはダブルクリックで「リネーム前」に追加できます。右端の区切り線をドラッグすると幅を変更でき、長い名前は下端の横スクロールバーで確認できます。項目にマウスを重ねると名前がポップアップ表示されます。
- 設定エリア: 処理モード／リネーム対象／リネーム範囲／連番の設定1／連番の設定2 の 5 ボックスを横一行に配置（最初の 3 つと設定2 は同じ固定幅、設定1 は画面幅に応じて可変）
- リネームボックスのツールバー: 追加／削除／クリア｜元に戻す／やり直し、右側に縮小／拡大（50〜150%、5% 刻み、既定 100%）と処理開始
- リネームボックス: リネーム前／リネーム後。中央の区切り線をドラッグすると幅を変更できます。

## 名前と拡張子の扱い

最後のピリオドより前を「名前」、後ろを「拡張子」として扱います（例: `album.cover.v2.jpg` → 名前 `album.cover.v2`、拡張子 `jpg`）。先頭のピリオド（`.gitignore` など）は名前に含みます。

- 名前のみ: 拡張子を維持して名前部分を変換
- 拡張子のみ: 名前を維持して拡張子部分を変換
- 名前＆拡張子: 名前全体を変換

## 安全機能

- リネーム後の名前が重複する場合は処理前にエラー表示します。大文字と小文字だけが違う名前同士は同一として扱い、意図しない上書きを防ぎます。
- サーバは一時名前に変更してから最終名へ変更する 2 段階処理で、バッチ内の入れ替えも安全に処理します。失敗時は可能な範囲でロールバックします。リネーム／検索／ピッカーは同時に 1 件だけ実行されます。
- フォルダ一覧では、読み取れない項目（権限なし・壊れたシンボリックリンクなど）があっても一覧全体が失敗しません。
- 設定（モード・対象・範囲・各入力値・言語・テーマ）は `localStorage` に保存されます。項目リストは保存されません。
- サーバは `127.0.0.1` のみにバインドされ、ループバック以外の Host 名（DNS リバインディング）は拒否します。API はカスタムヘッダ `X-TPR` を要求し、外部オリジンからの `Origin`／`Sec-Fetch-Site` も拒否するため、他のWebサイトからファイル操作APIを呼び出されることはありません。なお、同一PC上の他のローカルアプリからはこの防御は働かないため、常駐したまま不特定のプログラムを実行する環境では注意してください。
- 静的配信は UI アセット（HTML/CSS/JS/SVG/ICO）のみで、`server.js` や実行時ファイル・ドットファイルは返しません。CSP・`nosniff` 等のセキュリティヘッダを付け、ETag による再検証で無駄な再転送を避けます。

## ファイル構成

```
index.html          画面
css/style.css       スタイル（ライト／ダーク）
js/i18n.js          日本語／英語テキスト
js/icons.js         SVG アイコン
js/api.js           サーバ API ラッパー
js/app.js           アプリ本体
server.js           静的配信 + ファイル一覧 / 一括リネーム API
icon.svg            アプリアイコン
Start.command / Stop.command / Start.bat / Stop.bat  起動・停止スクリプト
.gitignore          実行時ファイル (server.pid / server.port / server.log) を無視
server.pid / server.port / server.log  実行時に生成される動作ファイル（配布物には含みません）
```

【YouTube解説動画】  
日本語版：https://youtu.be/plGqRchvgdc  
英語版：https://youtu.be/NiVTe3RcnTM  
