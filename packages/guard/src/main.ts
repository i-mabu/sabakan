#!/usr/bin/env bun
// ------------------------------------------------------------
// sabakan-guard CLI
// sabakan-guard run [--config guard.toml] [--dry-run] [--fail-on-incident]
// sabakan-guard validate [--config guard.toml]
// sabakan-guard status [--config guard.toml]
// sabakan-guard import-legacy --from <旧配置ディレクトリ> [--config guard.toml]
// ------------------------------------------------------------
import { ConfigError, loadConfig } from "./config.ts";
import { runGuard } from "./engine.ts";
import { Notifier } from "./notify.ts";
import { makeProviders, makeRunner } from "./providers.ts";
import { StateStore, importLegacyState } from "./state.ts";

const VERSION = "2.2.0";

function usage(): string {
  return `sabakan-guard ${VERSION} — サーバー自己監視・一次対処

使い方:
  sabakan-guard run [--config <path>] [--dry-run] [--fail-on-incident]
  sabakan-guard validate [--config <path>]
  sabakan-guard status [--config <path>]
  sabakan-guard import-legacy --from <dir> [--config <path>]
  sabakan-guard --help | --version

環境変数:
  SABAKAN_GUARD_CONFIG              設定ファイルのパス
  SABAKAN_GUARD_WEBHOOK_URL         管理者通知 Webhook URL (秘密情報)
  SABAKAN_GUARD_PUBLIC_WEBHOOK_URL  利用者向けお知らせ Webhook URL (秘密情報)
  SABAKAN_GUARD_DRY_RUN             1 で dry-run
  SABAKAN_GUARD_ACTIONS_ENABLED     1 で対処 (再起動・切り捨て) を有効化
  SABAKAN_GUARD_STATE_DIR           状態ディレクトリ
  SABAKAN_GUARD_DRY_RUN_STATE_DIR   dry-run 専用の状態出力先 (任意)
  SABAKAN_GUARD_NAME                表示名
  (旧 GUARD_* も後方互換として有効。新名が優先されます)
`;
}

function parseArgs(argv: string[]): { cmd: string; opts: Record<string, string | boolean> } {
  const [cmd = "run", ...rest] = argv;
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--fail-on-incident") opts.failOnIncident = true;
    else if (a === "--config") opts.config = rest[++i] ?? "";
    else if (a === "--from") opts.from = rest[++i] ?? "";
    else throw new ConfigError(`不明なオプション: ${a}`);
  }
  return { cmd, opts };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }
  if (argv.includes("--version")) {
    console.log(VERSION);
    return 0;
  }
  const { cmd, opts } = parseArgs(argv);
  const cfg = loadConfig(typeof opts.config === "string" && opts.config ? opts.config : undefined);
  if (opts.dryRun) cfg.dryRun = true;

  if (cmd === "validate") {
    for (const w of cfg.warnings) console.warn(`WARN: ${w}`);
    console.log(
      `設定は有効です: name=${cfg.name} checks=${cfg.checks.length} actions=${cfg.actions.enabled ? "有効" : "無効"} dryRun=${cfg.dryRun}`,
    );
    for (const c of cfg.checks)
      console.log(`  - ${c.id} (${c.type})${c.enabled ? "" : " [無効]"}${c.action ? ` action=${c.action.kind}` : ""}`);
    return 0;
  }

  if (cmd === "status") {
    // ---------------------------------------------------------
    // --dry-run 指定時は dry-run 専用出力先があればそちらを読む
    // ---------------------------------------------------------
    const dir = cfg.dryRun && cfg.dryRunStateDir ? cfg.dryRunStateDir : cfg.stateDir;
    const state = new StateStore(dir).load((m) => console.warn(m), { readOnly: true });
    console.log(
      JSON.stringify(
        {
          name: cfg.name,
          stateDir: dir,
          dryRun: state.dryRun ?? null,
          actionsEnabled: state.actionsEnabled ?? null,
          lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
          lastRunSummary: state.lastRunSummary ?? null,
          boardMessageId: state.boardMessageId ?? null,
          queuedDeliveries: state.queue.length,
          checks: state.checks ?? {},
          incidents: state.incidents,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "import-legacy") {
    if (typeof opts.from !== "string" || !opts.from)
      throw new ConfigError("import-legacy には --from <旧配置ディレクトリ> が必要です");
    const store = new StateStore(cfg.stateDir);
    const state = store.load((m) => console.warn(m));
    const byTarget = new Map<string, string>();
    for (const c of cfg.checks) {
      byTarget.set(c.id, c.id);
      if (c.target) byTarget.set(c.target, c.id);
      if (c.publicNotice) byTarget.set(c.publicNotice.feature, c.id);
    }
    const { imported } = importLegacyState(state, opts.from, byTarget, (m) => console.warn(m));
    store.save(state);
    console.log(`旧状態を取り込みました: ${imported.length ? imported.join(", ") : "(対象なし)"}`);
    return 0;
  }

  if (cmd !== "run") throw new ConfigError(`不明なコマンド: ${cmd}\n${usage()}`);

  const runner = makeRunner();
  const summary = await runGuard(cfg, {
    providers: makeProviders(runner),
    notifier: new Notifier(),
    log: (m) => console.log(m),
  });
  if (summary.lockedOut) return 0;
  return opts.failOnIncident ? summary.exitCode : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof ConfigError) {
      console.error(`設定エラー: ${e.message}`);
      process.exit(2);
    }
    console.error(e);
    process.exit(1);
  });
