import {
  applyModelFilter,
  applyModelTypeFilter,
  applyOnlyProviders,
  loadConfig,
} from "@core/config";
import { fetchBasellmEntries } from "@core/catalog/metadata";
import { gradeLanes } from "@core/quality/lane-grader";
import { NewApiClient } from "@core/vendors/newapi/client";
import { fetchAllPricingSources } from "@core/pricing/resolver";
import { resolveCanonicalByVote } from "@core/pricing/vote";
import { checkBalances, printBalanceSummary } from "@core/sync/balance";
import { loadTarget, runCatalog } from "@core/sync/catalog/run";
import { printReconcileSummary, runReconcile } from "@core/sync/reconcile/run";
import { buildCostReport, printCostReport } from "@core/sync/costs/report";
import {
  buildCostBreakdown,
  printCostBreakdown,
} from "@core/sync/costs/breakdown";
import {
  explicitWindow,
  makeWindow,
  parseSince,
} from "@core/sync/reconcile/window";
import {
  liveLaneReport,
  printLaneReport,
  rollupLaneReport,
} from "@core/quality/lane-report";
import { printMetadataSummary, runMetadataSync } from "@core/sync/metadata";
import { runReset } from "@core/sync/reset";
import { printResetSummary, printRunSummary, runSync } from "@core/sync/run";
import {
  judgeAllLanes,
  loadAnswerFingerprints,
  printFingerprintSummary,
  saveAnswerFingerprints,
  setAnswerFingerprintOptions,
} from "@core/testing/answer-fingerprints";
import { sourceOfFor } from "@core/testing/fingerprint-source";
import { VerdictStore } from "@core/infra/verdict-store";
import { blacklistReasons, compileRules } from "@core/decide/rules";
import { checkPrices, printPriceReport } from "@core/decide/prices";
import { decide, printDecideReport } from "@core/decide/run";
import { loadVerdictCache } from "@core/testing/verdict-cache";
import {
  prefixClusterReport,
  printPrefixClusterReport,
  setPrefixPolicy,
} from "@core/testing/prefix-clusters";
import { readLocaleFromGlobal, setLocale, t } from "@server/i18n";
import { Command } from "commander";
import { consola } from "consola";

setLocale(await readLocaleFromGlobal());
const program = new Command();
program.name("sync").description(t("CLI.APP_DESCRIPTION")).showHelpAfterError();

program
  .command("run")
  .description(t("CLI.COMMAND.RUN_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--only <providers>",
    t("CLI.OPTION.ONLY_PROVIDERS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--models <globs>",
    t("CLI.OPTION.ONLY_MODELS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--type <types>",
    t("CLI.OPTION.MODEL_TYPES"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--dry-run", t("CLI.OPTION.DRY_RUN"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      only: string[];
      models: string[];
      type: string[];
      dryRun?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      const config = applyModelTypeFilter(
        applyModelFilter(
          applyOnlyProviders(await loadConfig(options.config), options.only),
          options.models,
        ),
        options.type,
      );
      const result = await runSync(config, { dryRun: options.dryRun });
      printRunSummary(result);

      if (!result.success) {
        process.exitCode = 1;
      }
    },
  );

program
  .command("reset")
  .description(t("CLI.COMMAND.RESET_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--only <providers>",
    t("CLI.OPTION.ONLY_PROVIDERS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--models <globs>",
    t("CLI.OPTION.ONLY_MODELS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .action(
    async (options: { config?: string; only: string[]; models: string[] }) => {
      const config = applyModelFilter(
        applyOnlyProviders(await loadConfig(options.config), options.only),
        options.models,
      );
      const result = await runReset(config, {
        onlyProviders: options.only.length > 0,
      });
      printResetSummary(result);
    },
  );

program
  .command("metadata")
  .description(t("CLI.COMMAND.METADATA_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--models <globs>",
    t("CLI.OPTION.ONLY_MODELS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--dry-run", t("CLI.OPTION.METADATA_DRY_RUN"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      models: string[];
      dryRun?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      const config = applyModelFilter(
        await loadConfig(options.config),
        options.models,
      );
      const result = await runMetadataSync(config, { dryRun: options.dryRun });
      printMetadataSummary(result);
      if (result.failed > 0 || result.optionErrors.length > 0)
        process.exitCode = 1;
      // re-verify may leave unresolved probes running past its cutoff
      process.exit();
    },
  );

program
  .command("balance")
  .description(t("CLI.COMMAND.BALANCE_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--only <providers>",
    t("CLI.OPTION.ONLY_PROVIDERS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--json", t("CLI.OPTION.BALANCE_JSON"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      only: string[];
      json?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      if (options.json) consola.level = 0;
      const config = applyOnlyProviders(
        await loadConfig(options.config),
        options.only,
      );
      const result = await checkBalances(config);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else printBalanceSummary(result, options.verbose === true);
    },
  );

program
  .command("catalog")
  .description(t("CLI.COMMAND.CATALOG_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--only <providers>",
    t("CLI.OPTION.ONLY_PROVIDERS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--models <globs>",
    t("CLI.OPTION.ONLY_MODELS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--out <path>", t("CLI.OPTION.CATALOG_OUT"))
  .option("--json", t("CLI.OPTION.CATALOG_JSON"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      only: string[];
      models: string[];
      out?: string;
      json?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      const config = applyModelFilter(
        applyOnlyProviders(await loadConfig(options.config), options.only),
        options.models,
      );
      const result = await runCatalog(config, {
        out: options.out,
        json: options.json,
      });
      consola.success(
        t("CLI.CATALOG.WROTE", {
          rows: result.rows,
          providers: result.providers,
          path: result.path,
        }),
      );
      consola.info(
        t("CLI.CATALOG.SUMMARY_WROTE", { path: result.summaryPath }),
      );
    },
  );

program
  .command("reconcile")
  .description(t("CLI.COMMAND.RECONCILE_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option(
    "--only <providers>",
    t("CLI.OPTION.ONLY_PROVIDERS"),
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--since <duration>", t("CLI.OPTION.SINCE"), "24h")
  .option("--from <instant>", t("CLI.OPTION.FROM"))
  .option("--to <instant>", t("CLI.OPTION.TO"))
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      only: string[];
      since: string;
      from?: string;
      to?: string;
      json?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      if (options.json) consola.level = 0;
      const config = applyOnlyProviders(
        await loadConfig(options.config),
        options.only,
      );
      const result = await runReconcile(config, {
        since: options.since,
        from: options.from,
        to: options.to,
      });
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else printReconcileSummary(result);
      if (result.verdict === "leak") process.exitCode = 1;
    },
  );

program
  .command("costs")
  .description(t("CLI.COMMAND.COSTS_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option("--since <duration>", t("CLI.OPTION.COSTS_SINCE"), "30d")
  .option("--from <instant>", t("CLI.OPTION.FROM"))
  .option("--to <instant>", t("CLI.OPTION.TO"))
  .option("--breakdown <provider>", t("CLI.OPTION.COSTS_BREAKDOWN"))
  .option("--day <date>", t("CLI.OPTION.COSTS_DAY"))
  .option("--top <n>", t("CLI.OPTION.COSTS_TOP"), "15")
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .action(
    async (options: {
      config?: string;
      since: string;
      from?: string;
      to?: string;
      breakdown?: string;
      day?: string;
      top: string;
      json?: boolean;
    }) => {
      if (options.json) consola.level = 0;
      const config = await loadConfig(options.config);
      if (!config.verdictStore) throw new Error(t("CLI.COSTS.NO_STORE"));
      const store = new VerdictStore(config.verdictStore);
      if (options.breakdown) {
        const day =
          options.day ??
          new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
        const result = await buildCostBreakdown(
          config,
          store,
          options.breakdown,
          day,
        );
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else printCostBreakdown(result, Number(options.top) || 15);
        return;
      }
      const window = options.from
        ? explicitWindow(options.from, options.to ?? "now")
        : makeWindow(parseSince(options.since));
      const report = await buildCostReport(config, store, window);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printCostReport(report);
    },
  );

program
  .command("fingerprints")
  .description(t("CLI.COMMAND.FINGERPRINTS_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option("--model <glob>", t("CLI.OPTION.FINGERPRINT_MODEL"))
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .action(
    async (options: { config?: string; model?: string; json?: boolean }) => {
      const config = await loadConfig(options.config);
      const store = config.verdictStore
        ? new VerdictStore(config.verdictStore)
        : undefined;
      setAnswerFingerprintOptions(config.authenticity?.answerFingerprint);
      await loadAnswerFingerprints(store);
      const summary = judgeAllLanes(sourceOfFor(config));
      saveAnswerFingerprints(summary);
      if (options.json) console.log(JSON.stringify(summary, null, 2));
      else printFingerprintSummary(summary, options.model);
    },
  );

program
  .command("prefix-report")
  .description(t("CLI.COMMAND.PREFIX_REPORT_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option("--model <glob>", t("CLI.OPTION.FINGERPRINT_MODEL"))
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .action(
    async (options: { config?: string; model?: string; json?: boolean }) => {
      const config = await loadConfig(options.config);
      const store = config.verdictStore
        ? new VerdictStore(config.verdictStore)
        : undefined;
      setPrefixPolicy(config.authenticity?.prefix);
      await loadVerdictCache(store);
      const report = prefixClusterReport();
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printPrefixClusterReport(report, options.model);
    },
  );

program
  .command("decide")
  .description(t("CLI.COMMAND.DECIDE_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option("--why <lane>", t("CLI.OPTION.DECIDE_WHY"))
  .option("--prices", t("CLI.OPTION.DECIDE_PRICES"))
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .option("-v, --verbose", t("CLI.OPTION.VERBOSE"))
  .action(
    async (options: {
      config?: string;
      why?: string;
      prices?: boolean;
      json?: boolean;
      verbose?: boolean;
    }) => {
      if (options.verbose) consola.level = 4;
      const config = await loadConfig(options.config);
      const text = await Bun.file(options.config ?? "config.yml").text();
      const [target] = await Promise.all([
        loadTarget(config),
        loadVerdictCache(
          config.verdictStore
            ? new VerdictStore(config.verdictStore)
            : undefined,
        ),
      ]);
      const report = decide(
        config,
        target.channels,
        compileRules(config, blacklistReasons(text)),
      );
      const prices = options.prices
        ? await checkPrices(config, target, report)
        : undefined;
      if (options.json)
        console.log(JSON.stringify({ ...report, prices }, null, 2));
      else {
        printDecideReport(report, options.why);
        if (prices) printPriceReport(prices);
      }
    },
  );

program
  .command("grade")
  .description(t("CLI.COMMAND.GRADE_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .action(async (options: { config?: string }) => {
    const config = await loadConfig(options.config);
    try {
      const result = await gradeLanes(
        new NewApiClient(config.target, "target"),
        config,
      );
      if (!result) process.exitCode = 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      consola.warn(t("CORE.LANE_GRADER.SKIPPED", { reason }));
      // A sync churning channels mid walk; the next 15 minute tick reads a full list.
      if (!reason.startsWith("channel list incomplete")) process.exitCode = 1;
    }
  });

program
  .command("lane-report")
  .description(t("CLI.COMMAND.LANE_REPORT_DESC"))
  .option("-c, --config <path>", t("CLI.OPTION.CONFIG_PATH"))
  .option("--day <day>", t("CLI.OPTION.LANE_DAY"))
  .option("--live", t("CLI.OPTION.LANE_LIVE"))
  .option("--all", t("CLI.OPTION.LANE_ALL"))
  .option("--limit <n>", t("CLI.OPTION.LANE_LIMIT"), "30")
  .option("--json", t("CLI.OPTION.RECONCILE_JSON"))
  .action(
    async (options: {
      config?: string;
      day?: string;
      live?: boolean;
      all?: boolean;
      limit: string;
      json?: boolean;
    }) => {
      const config = await loadConfig(options.config);
      const yesterday = new Date(Date.now() - 86_400_000)
        .toISOString()
        .slice(0, 10);
      const report = options.live
        ? await liveLaneReport(config, options.all)
        : await rollupLaneReport(
            config,
            options.day ?? yesterday,
            Number(options.limit),
            options.all,
          );
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printLaneReport(report);
    },
  );

program
  .command("ui")
  .description(t("CLI.COMMAND.UI_DESC"))
  .option("-p, --port <port>", t("CLI.OPTION.PORT"), "3000")
  .action(async (options: { port: string }) => {
    process.env.PORT = options.port;
    const { app, UI_HOSTNAME } = await import("@server/route");
    app.listen({ port: Number(options.port), hostname: UI_HOSTNAME });
    consola.success(t("CLI.STATUS.UI_RUNNING", { port: options.port }));
  });

program
  .command("baseline")
  .description("Dump every canonical (voted) list price as USD per 1M tokens")
  .option("--out <path>", "output JSON path", "baseline.json")
  .action(async (options: { out: string }) => {
    const sources = await fetchAllPricingSources(
      await fetchBasellmEntries(),
      await loadConfig(),
    );
    const names = new Set<string>();
    for (const s of sources)
      for (const k of s.pricing.candidates.keys()) names.add(k);
    const out: Record<
      string,
      { input_usd_per_m: number; output_usd_per_m: number; sources: string[] }
    > = {};
    for (const m of [...names].sort()) {
      const vote = resolveCanonicalByVote(m, sources, new Map());
      if (!vote.cluster) continue;
      out[m] = {
        input_usd_per_m: +(vote.cluster.modelRatio * 2).toFixed(4),
        output_usd_per_m: +(
          vote.cluster.modelRatio *
          2 *
          vote.cluster.completionRatio
        ).toFixed(4),
        sources: vote.cluster.members,
      };
    }
    await Bun.write(
      options.out,
      JSON.stringify(
        { generated_at: new Date().toISOString(), models: out },
        null,
        1,
      ),
    );
    consola.info(
      `baseline: ${Object.keys(out).length} voted of ${names.size} names -> ${options.out}`,
    );
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
