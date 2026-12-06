# discord-agent-remote

> スマホの Discord DM から自宅 PC の Claude Code に指示を出し、危険な操作は1回ずつスマホで承認する bot。

[English](README.md) | 日本語

![メッセージと承認の流れ: スマホ、Discord DM、bot、claude CLI、PermissionRequest hook、承認カード、許可または却下](docs/flow.svg)

## これは何か、なぜ作ったか

Claude Code はファイルを書き換え、シェルを動かし、ブラウザも操作します。だから実行前に許可を求めますが、その許可は普通、PC の前にいないと出せません。

`discord-agent-remote` は、そのやり取りをスマホに移す小さな bot です。自分専用の Discord bot に DM で指示を送ると、PC 上で `claude -p` が起動します。Claude Code が許可を求めるたびに、実際の操作内容つきのカードが DM に届き、**この操作を1回承認** か **却下** を押すと、実行が続くか止まります。

- 受け付けるポートも、トンネルも、外部サービスもありません。bot は Discord への外向きの接続だけを張り、hook の受け口は `127.0.0.1` でだけ待ちます。
- 依存パッケージなし。Node.js 24 の標準機能（`WebSocket`・`fetch`・`node:sqlite`）だけで動き、Discord の Gateway は公式資料に合わせて自作しています。
- Claude Code 自身の安全判定は弱めません。タスクは Claude Code の `default` の権限モードで動くので、Claude Code が確認を求める操作（シェルのコマンド・ファイルの編集）はすべてスマホにカードとして届きます。その上に「本人だけの承認」を足し、安全に表示できないものは拒否します。

Anthropic 社・Discord 社とは関係ありません。

## 機能

- **本人だけが操作できる。** メッセージ・スラッシュコマンド・ボタン・フォームは、指定した Discord ユーザー ID からだけ受け付けます。ほかは拒否して監査記録に残します。
- **ツールごとの承認カード。** Claude Code の `PermissionRequest` HTTP hook を中継します。カードは一回限りの nonce・期限（最長5分）・タスク・ツール名・入力内容の SHA-256 に結び付き、押した時点で照合します。長い入力は全文を添付します。
- **表示前の拒否。** 秘密・認証ファイル・未知の MCP ツール・削除や送信や公開に当たる入力は、カードにせず hook へ deny を返します。
- **実行前の承認。** 既定の `act` レーンは、タスクを始める前にも承認カードを出します。メッセージに危険な語（送信・削除・push・購入・token など）があれば、どのレーンでもカードを出します。
- **2つのレーン。** 通常作業の `act`、読み取り専用の質問の `ask`（Read・Glob・Grep だけ）。
- **スマホで読みやすい出力。** 1タスクにつき状態カード1枚を数秒ごとに更新し、完了したときだけ新しいメッセージ（スマホの通知）を送ります。長い結果は `.md` 添付、作業フォルダで git の差分があればプレビューします。
- **連投のまとめ。** 続けて送った複数のメッセージは1つの指示になります（3秒窓・最大15秒）。添付は URL として渡します。
- **再起動に強い。** タスク・承認・Gateway のセッションは SQLite（WAL）に保存します。再起動後、実行中だったタスクは「中断」にし、勝手に再実行しません。
- **任意:** 音声メッセージのローカル文字起こし（faster-whisper・既定は無効）、私設サーバーのチャンネルで1タスク1スレッドにするモード。

## クイックスタート

必要なもの: Node.js 24 以上、導入とサインイン済みの Claude Code CLI（`claude` が `PATH` にあり、`--permission-mode`・`--permission-prompts`・HTTP hook が使えること。Claude Code 2.1.337 で確認済み。`claude --help` で確認）、Discord アカウント。

**1. Discord アプリを作る。** [Developer Portal](https://discord.com/developers/applications) で New Application、Bot の Reset Token でトークンを控える（表示は1回だけ）。**Public Bot はオフ**にします。General Information の Application ID も控えます。DM だけで使うなら Message Content intent は不要です。

**2. 自分しかいないサーバーに招待する。** Discord は、同じサーバーにいる bot にしか DM できません。自分専用のサーバーを作り、次の URL を開きます（`APP_ID` を置き換え）。

```
https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot%20applications.commands&permissions=309237763136
```

**3. 自分のユーザー ID を調べる。** 設定の「詳細設定」で開発者モードを有効にし、自分の名前を右クリックして「ユーザー ID をコピー」。

**4. 秘密を状態ディレクトリに置く。** 状態ディレクトリは、Windows が `%APPDATA%\discord-agent-remote`、それ以外が `~/.discord-agent-remote` です（`DISCORD_AGENT_HOME` で変更できます）。

```powershell
# Windows
New-Item -ItemType Directory -Force $env:APPDATA\discord-agent-remote | Out-Null
Copy-Item .env.example $env:APPDATA\discord-agent-remote\.env
notepad $env:APPDATA\discord-agent-remote\.env
```

```sh
# macOS / Linux
mkdir -p ~/.discord-agent-remote && cp .env.example ~/.discord-agent-remote/.env
chmod 600 ~/.discord-agent-remote/.env && "${EDITOR:-nano}" ~/.discord-agent-remote/.env
```

`DISCORD_AGENT_BOT_TOKEN`・`DISCORD_AGENT_APPLICATION_ID`・`DISCORD_AGENT_OWNER_IDS` を埋めます。`.env` はこの repo に置きません（誤って置いても Git に入らないよう除外してあります）。

**5. 確認して起動する。** Claude Code に作業させたいフォルダで bot を起動します（または `workDir` を設定）。そのフォルダは状態ディレクトリを含んでも、状態ディレクトリの中にあってもいけません。重なっていると bot は起動を拒否します。

```sh
npm test                 # オフラインの自己テスト（Discord にも実モデルにもつながない）
node bot.mjs --check     # トークンの持ち主を Discord に問い合わせる。表示するのはトークンの長さだけ
cd /path/to/your/project && node /path/to/discord-agent-remote/bot.mjs
```

bot に `/help` と DM してみてください。最初は `ask: このフォルダに何がある？` で試し、次に `README.md の誤字を直して` のような普通の文を送って、承認カードが届くのを確かめます。

**6. 任意: ログオン時に自動起動する（Windows）。**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 -WorkDir D:\projects -Start
# 外すとき:  ... -File .\install-autostart.ps1 -Uninstall
```

ユーザー単位のタスクスケジューラ登録です（ログオン時とスリープ復帰時・コンソールは非表示・タスクに認証情報は入りません）。テストはこのスクリプトを実行しません。macOS・Linux では `launchd` や systemd のユーザーユニットで `node bot.mjs` を動かしてください（同梱はありません）。

### 使い方

- DM に普通に書くとタスクになります。先頭に `!ask ` か `ask: ` を付けると読み取り専用、既定は `act` です。
- `/task`・`/form`（長文）・`/status`・`/approve`（承認待ちカードの出し直し）・`/cancel <タスクID>`・`/help`。
- 状態カードのボタン: 中止、失敗後の「もう一度」。
- PC 側から: `node bot.mjs --notify report.md [--attach a.pdf,b.py]` で DM にメッセージ（と最大10ファイル）を送れます。

## 設定

秘密は環境変数か `<状態ディレクトリ>/.env` から読みます。それ以外は `<状態ディレクトリ>/config.json` に書きます（すべて任意。`config.example.json` を参照）。

| 環境変数 | 意味 |
|---|---|
| `DISCORD_AGENT_BOT_TOKEN` | bot トークン（秘密） |
| `DISCORD_AGENT_APPLICATION_ID` | アプリケーション ID |
| `DISCORD_AGENT_OWNER_IDS` | 操作を許す Discord ユーザー ID（カンマ区切り） |
| `DISCORD_AGENT_GUILD_ID`・`DISCORD_AGENT_CHANNEL_ID` | 任意。私設サーバーとコマンド用チャンネル。1タスク1スレッドになる（Message Content intent をオン） |
| `DISCORD_AGENT_HOME` | 状態ディレクトリの場所 |
| `DISCORD_AGENT_WORKDIR` | Claude Code が作業するフォルダ（既定: 起動したときのカレント） |
| `DISCORD_AGENT_CLAUDE` | `claude` 実行ファイルのパス（既定: `PATH` の `claude`） |

| `config.json` のキー | 既定 | 意味 |
|---|---|---|
| `defaultLane`・`allowedLanes` | `act`・`["act","ask"]` | 使えるレーン |
| `approvalLanes` | `["act"]` | 実行前の承認を必ず求めるレーン。`act` は外せません |
| `approvalTtlMinutes` | 30 | 実行承認の有効期間（ツール承認は最長5分） |
| `taskTimeoutMinutes` | 40 | この時間で `claude` を止める |
| `maxConcurrent` | 1 | 同時に動かすタスク数 |
| `debounceMs`・`debounceMaxMs` | 3000・15000 | 連投まとめの窓と上限 |
| `maxPromptChars` | 6000 | これを超える指示は切る |
| `permissionMode` | `"default"` | `default` はシェルのコマンドと編集をすべてスマホへ送る。`auto` は Claude Code の判定がほとんどを黙って許可する。環境変数: `DISCORD_AGENT_PERMISSION_MODE` |
| `claudeCommand` | `["claude"]` | 起動コマンド（配列）。例: `["D:/tools/claude/claude.exe"]` |
| `workDir` | カレント | Claude Code の作業フォルダ |
| `healthPort` | 19995 | `/health` と hook の受け口（loopback） |
| `diffPreview` | true | 完了後に作業フォルダの git 差分を投稿 |
| `registerCommands` | true | 起動時にスラッシュコマンドを登録 |
| `voice.enabled`・`voice.python`・`voice.model` | false・`python`（Windows）/ `python3`・`large-v3-turbo` | ローカル音声文字起こし（`pip install faster-whisper` が必要） |

状態ディレクトリには `state.sqlite3`、`out/<タスク>.md`（結果の全文）、`logs/bot.log` も置かれます。`.env` や `config.json` を直したら再起動してください。

`claudeCommand` はシェルを通さず起動するため、Windows の npm 版 `.cmd` は使えません。本物の `claude.exe`（または `["node", "path/to/cli.js"]`）を指定してください。

## セキュリティモデル

**目的。** スマホの Discord セッションを握った人でも、本人が PC で承認した範囲を超えては何もできず、他人は何もできないこと。

**想定する脅威。** 他の Discord ユーザーからの操作、PC 上の別プロセスによる hook の呼び出し、承認ボタンの使い回し・二重押し・期限切れ、承認後のタスク書き換え、承認カード経由の秘密の流出、Claude に意図しない操作を頼ませるプロンプトインジェクション。

**守れていること**

- `DISCORD_AGENT_OWNER_IDS` にある ID だけがタスクを作り、ボタンを押せます。リストが空なら全員拒否です。他の人の操作は「所有者専用」と返し、記録に残します。
- 実行承認は、タスク・レーン・指示文・送信者の SHA-256 に結び付きます。カードを出した後に記録が変わると、押しても実行しません（`deny_drift`）。nonce はランダムで1回限りで、`pending` からの更新は1回だけ成功するため、二重押しで2回実行されることはありません。
- hook の受け口は、`POST`・64KB 以下の JSON・1回の実行だけ有効な256ビットのランダムな Bearer トークン（定数時間比較）・一致するタスク ID があり、そのタスクが実行中で Discord 接続が ready のときだけ受け付けます。同時に待たせるのは最大8件です。
- トークンは、Claude Code が hook のヘッダに展開する環境変数だけで `claude` に渡します。コマンドラインにも設定 JSON にも値は出ません。bot 自身の Discord トークンは子プロセスの環境から外します。
- ツール承認は、タスク・ツール名・入力そのものの SHA-256 に結び付きます。入力の変更、期限切れ、取消、タスク終了、Discord の切断、再起動のどれでも deny になります。恒久的な許可ルールは保存しません。
- 表示する前に、未知の MCP ツール（入力も副作用も確かめられない）、`.env`・`.ssh/`・`credentials*`・`id_rsa` などの認証ファイル、秘密の形をした文字列、秘密らしい名前の環境変数の値と一致する入力を拒否します。削除・送信・公開・購入に当たる入力も、中継せず拒否します。
- 指示は `shell: false` で `claude` に1つの引数として渡し、Discord の文字列をコマンド文字列に連結しません。`claude` に足すディレクトリは `out/` だけで、`.env` のある状態ディレクトリは渡しません。
- bot は CLI の JSON 結果を読みます。権限の拒否・`is_error`・不正な出力・0 以外の終了コードは失敗として記録し、保存するのは結果本文だけです。拒否された入力はログに出しません。

**守れていないこと（正直な限界）**

- **秘密の検出はベストエフォート。** 正規表現と、既知の環境変数の値との完全一致です。変わった形の秘密はカードに出ることがあります。押す前に必ず読んでください。
- **届くのは Claude Code が実際に出した確認だけ。** `default` モードではシェルのコマンドと編集はすべて届きますが、作業フォルダ内の読み取りはカードなしで許可されます。`"permissionMode": "auto"` にすると、Claude Code の安全判定がほとんどの操作を黙って許可し、判定が上げたものだけが届きます。Claude Code 2.1.337 で試したところ、ファイルを書く Bash のコマンドは、作業フォルダの外でもカードなしで実行されました。作業フォルダは小さく保ち、秘密を置かないでください。
- **自分の Claude Code の設定はそのまま読み込まれます。** 実行役は設定の読み込み元を切り離さないので、`permissions.allow` で事前に許可したもの（例 `Bash(npm:*)`）はカードなしで実行され、グローバルの hook も動きます。1手ずつの承認に頼る前に、その設定を見直してください。
- **サンドボックスではありません。** 許可した Bash は、あなたの権限でそのまま動きます。送信・削除の語の一覧は目安で、言い換えは通りえます。
- **経路に Discord がある。** 指示・カードに出るツール入力・結果は Discord のサーバーを通ります。private な Discord チャットに書けない内容には使わないでください。
- **Discord アカウントがリモコンになる。** 2要素認証を使い、Public Bot をオフにし、自分しかいないサーバーにだけ招待してください。
- **ローカルからの攻撃。** あなたのユーザーで動く別プロセスは `.env` を読め、loopback のポートにも届きます（実行ごとのトークンが無ければ通りません）。PC が侵害された場合はテストの対象外です。
- **プロンプトインジェクション。** Claude が読むファイルや Web ページの文面で、意図しないツール実行を求めさせられることはあります。最後の関門は承認カードです。
- **検証の範囲。** 自己テストは偽物だけで動きます。このコードの以前の私的な版は実際の Discord Gateway と Claude Code の HTTP hook で動かしましたが、この repo の写しで確かめたのはオフラインのテストまでです（下記）。

脆弱性の報告は [SECURITY.md](SECURITY.md) に従ってください。

## テスト

```sh
npm test      # node bot.mjs --self-test と同じ
```

33項目。依存なし・ネットワークなし・モデルなし。Gateway の状態遷移（Hello・Identify・Resume・zombie 検知・close code）、REST のレート制限、本人だけの認可、承認の結び付け（使い回し・改ざん・期限・二重押し・再起動）、loopback の hook（不正トークン・過大本文・秘密・未知ツール・切断）、設定、実行役を確かめます。

実行役のテストは、**偽の `claude` 実行ファイル**（`fixtures/fake-claude.mjs`）を本物の子プロセスとして起動します。引数配列の中身、指示が1引数のままであること、hook のトークンが環境変数だけにあること、bot のトークンが子へ渡らないこと、拒否・エラー・不正な出力・終了コードの分類、中止とタイムアウトに加え、1本の通し検証があります。偽の CLI が `--settings` の hook 定義を読み、Claude Code と同じように bot の loopback へ問い合わせ、本人が偽の承認カードで許可か却下を押し、タスクが完了か失敗で終わる流れです。

本物の Claude Code 2.1.337 と実モデル（Discord なし）でも一度、手で確かめました。実行役の引数そのままで、Claude Code が Bash のコマンドについて正しいトークンで loopback の hook を呼び、却下では止まり（終了コード 1・ファイルなし）、許可では実行されました（終了コード 0・ファイルあり）。

確かめていないもの: 本物の Discord とスマホの画面、音声文字起こし、`install-autostart.ps1`（構文の確認のみ）、Linux と macOS。

## 構成

| ファイル | 役割 |
|---|---|
| `bot.mjs` | Gateway・REST・認可・承認・タスクキュー・hook の受け口・`/health` |
| `runner.mjs` | `claude -p` の組み立て・hook 設定・結果の判定・プロセス制御 |
| `selftest.mjs`・`fixtures/fake-claude.mjs` | オフラインのテストと偽の CLI |
| `voice_transcribe.py` | 任意のローカル文字起こし |
| `install-autostart.ps1` | 任意の Windows 自動起動 |

## 既知の限界

- bot が返すメッセージは今のところ日本語です。文字列は単純で、翻訳しやすい形です。
- `--output-format json` は最後にまとめて答えが返るため、状態カードはスピナーと経過時間を出し、ツールの実況は出しません。
- ツール入力のキーワード判定は意図的に粗くしてあります。`git push` や `rm` のような命令、または「delete」を含む本文のファイルは、表示せず拒否します。その手順は自分でやってください。
- Discord は添付ファイル名の日本語などの非 ASCII 文字を削ります。
- PC が切れている間に送った DM は、Gateway が再送しないので届きません。

## ライセンス

[MIT](LICENSE)。任意の音声文字起こしは [faster-whisper](https://github.com/SYSTRAN/faster-whisper)（MIT）を使いますが、同梱はしていません。
